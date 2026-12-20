import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';
import express from 'express';

import {
  bootstrapNewAgentSession,
  createAgentExpEventWatcher,
  createAgentsRouter,
  createAgentsService,
  resolveDeterministicPokemonId,
  type AgentProgressionUpdatedPayload,
  type OnAgentCreatedMeta,
} from '@/modules/agents/index.js';
import { slugifyAgentId } from '@/modules/agents/agents.service.js';
import {
  APP_CONFIG_TABLE_SCHEMA_SQL,
  createWorkbenchAgentsRepository,
  createWorkbenchTasksRepository,
  SYNC_V3_TABLES_SCHEMA_SQL,
  WORKBENCH_AGENTS_TABLES_SCHEMA_SQL,
  WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
} from '@/modules/database/index.js';
import { createSyncRepository, createSyncService } from '@/modules/sync/index.js';
import type {
  DispatchManagedPtyInput,
  ManagedPtyLifecycleEvent,
  ManagedPtyStatusSnapshot,
} from '@/modules/websocket/index.js';
import { BASE_FORM_POKEMON_IDS } from '@/shared/index.js';
import type { AgentRecord, WorkbenchAgentDbRecord } from '@/shared/types.js';

function createMemoryRepos(selfPeerId = 'node-self') {
  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(APP_CONFIG_TABLE_SCHEMA_SQL);
  db.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);
  db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
  db.exec(SYNC_V3_TABLES_SCHEMA_SQL);
  const syncRepo = createSyncRepository(() => db);
  const syncService = createSyncService({
    repository: syncRepo,
    getSelfPeerId: () => selfPeerId,
    getSelfDisplayName: () => 'Mac-Hub',
    getSelfPlatform: () => 'darwin',
  });
  return {
    db,
    tasksRepository: createWorkbenchTasksRepository(() => db),
    agentsRepository: createWorkbenchAgentsRepository(() => db),
    syncRepo,
    syncService,
  };
}

async function startHttpServer(app: express.Express): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function makeLiveSnapshot(overrides: Partial<ManagedPtyStatusSnapshot> = {}): ManagedPtyStatusSnapshot {
  return {
    taskId: 'task-management',
    provider: 'agy',
    sessionId: 'sess-fe-live',
    ptyKey: 'pty-fe-live',
    cwd: os.tmpdir(),
    alive: true,
    attachedClients: 0,
    busy: true,
    state: 'running',
    turnCompleted: false,
    recentOutput: '',
    lastOutputAt: new Date().toISOString(),
    lastDispatchedAt: null,
    userTypingActive: false,
    externalLockDetected: false,
    agySummary: null,
    ...overrides,
  };
}

describe('FRIDAY 2.0 agents module (legacy backfill, workspace files, CRUD & remote aggregation)', () => {
  it('matches deterministic Pokémon IDs (_friday=493)', () => {

    assert.equal(resolveDeterministicPokemonId({ taskId: '_friday', sessionId: 'any-sid' }), 493);
    const poke1 = resolveDeterministicPokemonId({ taskId: 'friday-group-chat', nodeId: 'local', sessionId: 'sess-abc' });
    const poke2 = resolveDeterministicPokemonId({ taskId: 'friday-group-chat', nodeId: 'local', sessionId: 'sess-abc' });
    assert.equal(poke1, poke2);
    assert.notEqual(poke1, 25);
    assert.notEqual(poke1, 493);
    assert.ok(poke1 >= 1 && poke1 <= 1025);
  });

  it('retires workbench_task_sessions cloning on startup: ensureStartupCoordinator only ensures local coordinator and idempotently backfills Pokémon personas', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agents-startup-'));
    const fridayDir = path.join(root, 'tasks', '_friday');
    fs.mkdirSync(fridayDir, { recursive: true });

    const { db, tasksRepository, agentsRepository } = createMemoryRepos();
    try {
      // Seed legacy rows directly in workbench_task_sessions — startup MUST NOT scan or clone them into ghost agents!
      tasksRepository.createTask({
        id: '_friday',
        title: '星期五',
        taskDir: fridayDir,
      });
      tasksRepository.createTask({
        id: 'task-management',
        title: '任务管理系统',
        taskDir: path.join(root, 'tasks', 'task-management'),
      });
      db.prepare(
        `INSERT INTO workbench_task_sessions (node_id, task_id, provider, session_id, label)
         VALUES ('node-self', '_friday', 'agy', 'f-high-1', 'high'),
                ('node-self', 'task-management', 'agy', 'fe-sess-1', '前端主会话')`,
      ).run();

      const service = createAgentsService({
        workbenchRoot: root,
        agentsRepository,
        tasksRepository,
        nodeName: 'Mac-Hub',
        broadcast: () => undefined,
        listAllPtySnapshots: () => [],
      });

      // 1. Fresh node with legacy task sessions: ONLY bootstraps single local coordinator `_friday` (no ghost clones!).
      const first = await service.ensureStartupCoordinator();
      assert.deepEqual(first.createdAgentIds, ['_friday']);
      assert.equal(agentsRepository.listAgents({ includeArchived: true }).length, 1);
      assert.equal(agentsRepository.getAgentBySession('agy', 'fe-sess-1', 'local'), null);
      assert.equal(agentsRepository.listProjectMembers({ projectId: 'task-management' }).length, 0);

      // 2. Second call to `ensureStartupCoordinator` is strictly idempotent.
      const second = await service.ensureStartupCoordinator();
      assert.deepEqual(second.createdAgentIds, []);
      assert.equal(agentsRepository.listAgents({ includeArchived: true }).length, 1);

      // 3. Existing active agent with hand-written AGENTS.md and bound Pokémon gets persona block backfilled
      //    without overwriting any hand-written content or memory.md.
      const existingDir = path.join(root, 'agents', 'friday-custom');
      fs.mkdirSync(existingDir, { recursive: true });
      const handWrittenAgentsMd = '# 阿尔宙斯（Mac 总控）\n\n你是本机总控。\n\n## 启动习惯\n\n- 严禁覆盖这条手写规则\n';
      const handWrittenMemoryMd = '# 私人记忆\n\n- 严禁触碰 memory.md\n';
      fs.writeFileSync(path.join(existingDir, 'AGENTS.md'), handWrittenAgentsMd, 'utf8');
      fs.writeFileSync(path.join(existingDir, 'memory.md'), handWrittenMemoryMd, 'utf8');
      agentsRepository.createAgent({
        id: 'friday-custom',
        name: '阿尔宙斯',
        isCoordinator: true,
        provider: 'agy',
        sessionId: 'sess-arceus',
        avatarPokemonId: 493,
        workspaceDir: existingDir,
        launchCwd: fridayDir,
        status: 'active',
      });

      const third = await service.ensureStartupCoordinator();
      assert.deepEqual(third.createdAgentIds, []);
      assert.deepEqual(third.syncedPersonaAgentIds, ['friday-custom']);

      const syncedAgentsMd = fs.readFileSync(path.join(existingDir, 'AGENTS.md'), 'utf8');
      assert.ok(syncedAgentsMd.includes('# 阿尔宙斯（Mac 总控）'));
      assert.ok(syncedAgentsMd.includes('`#0493` 阿尔宙斯'));
      assert.ok(syncedAgentsMd.includes('彩蛋称号「创世神」'));
      assert.ok(syncedAgentsMd.includes('严禁覆盖这条手写规则'));
      assert.equal(fs.readFileSync(path.join(existingDir, 'memory.md'), 'utf8'), handWrittenMemoryMd);

      // 4. Subsequent sync is strictly idempotent (zero changes).
      const fourth = await service.ensureStartupCoordinator();
      assert.deepEqual(fourth.syncedPersonaAgentIds, []);
    } finally {
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('supports /api/agents REST CRUD, live PTY status, reverse project lookup, workspace file editing, and ?scope=all remote aggregation', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agents-rest-'));
    const { db, tasksRepository, agentsRepository, syncService } = createMemoryRepos();
    syncService.applySyncOps(
      [
        {
          originPeerId: 'node-win-1',
          originEpoch: 'ep-win-1',
          originSeq: 1,
          hlc: '0000000000001_0000_node-win-1',
          domain: 'agent',
          entityKey: 'node-win-1:win-gpu-trainer',
          opType: 'upsert',
          payload: {
            ownerPeerId: 'node-win-1',
            agentId: 'win-gpu-trainer',
            name: 'GPU 训练专员',
            isCoordinator: false,
            avatarPokemonId: 6,
            level: 12,
            exp: 1728,
            totalTokens: 17_280_000,
            everstone: false,
            status: 'active',
            boundSessionId: 'win-sess-1',
            provider: 'codex',
            rev: 1,
            deletedAt: null,
          },
        },
      ],
      { isReplay: true },
    );

    // Seed a mock remote node serving GET /api/agents?scope=local with X-Node-Token.
    const remoteApp = express();
    remoteApp.get('/api/agents', (req, res) => {
      if (req.headers['x-node-token'] !== 'win-agent-token') {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      res.json({
        agents: [
          {
            id: 'win-gpu-trainer',
            nodeId: 'local',
            name: 'GPU 训练专员',
            isCoordinator: false,
            provider: 'codex',
            sessionId: 'win-sess-1',
            avatarPokemonId: 6,
            workspaceDir: 'D:/workbench/agents/win-gpu-trainer',
            launchCwd: 'D:/workbench/agents/win-gpu-trainer',
            status: 'active',
            createdAt: '2026-12-05T00:00:00.000Z',
            updatedAt: '2026-12-05T00:00:00.000Z',
            projects: [],
            alive: true,
            busy: false,
            ptyState: 'idle',
          },
        ],
        nodes: [],
        queriedAt: new Date().toISOString(),
      });
    });
    const remoteServer = await startHttpServer(remoteApp);

    tasksRepository.createTask({
      id: 'proj-alpha',
      title: 'Alpha 核心项目',
      status: 'in_progress',
      taskDir: path.join(root, 'tasks', 'proj-alpha'),
    });

    const service = createAgentsService({
      workbenchRoot: root,
      agentsRepository,
      tasksRepository,
      syncService,
      nodeName: 'Mac-Hub',
      broadcast: () => undefined,
      listAllPtySnapshots: () => [makeLiveSnapshot({ sessionId: 'sess-fe-live', alive: true, busy: true, state: 'running' })],
      nodesService: {
        getSelfId: () => 'node-self',
        isPeerOnline: (pid) => pid === 'node-win-1',
        listStoredRemoteNodes: () => [
          {
            id: 'node-win-1',
            peerId: 'node-win-1',
            name: 'Win工作机',
            url: remoteServer.baseUrl,
            token: 'win-agent-token',
            insecureTls: false,
            createdAt: '2026-12-05T00:00:00.000Z',
            updatedAt: '2026-12-05T00:00:00.000Z',
          },
        ],
      },
    });

    const app = express();
    app.use(express.json());
    app.use('/api/agents', createAgentsRouter(service));
    const server = await startHttpServer(app);

    try {
      const rejectCwd = async (method: string, suffix: string) => {
        const response = await fetch(server.baseUrl + '/api/agents' + suffix, {
          method, headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'forbidden', id: 'outside', launchCwd: root }),
        });
        assert.equal(response.status, 400);
      };
      await rejectCwd('POST', '');
      assert.equal(agentsRepository.getAgent('outside'), null);
      // 1. POST /api/agents creates personal workspace + AGENTS.md + memory.md + binds initialProjects.
      const createRes = await fetch(`${server.baseUrl}/api/agents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'fe-specialist',
          name: '前端研发',
          isCoordinator: false,
          provider: 'agy',
          sessionId: 'sess-fe-live',
          initialProjects: [{ projectId: 'proj-alpha', memberRole: 'dev' }],
        }),
      });
      assert.equal(createRes.status, 201);
      const createdJson = (await createRes.json()) as {
        agent: {
          id: string;
          avatarPokemonId: number;
          workspaceDir: string;
          launchCwd: string;
          alive: boolean;
          busy: boolean;
          projects: Array<{ projectId: string; projectTitle: string; memberRole: string }>;
        };
      };
      assert.equal(createdJson.agent.id, 'fe-specialist');
      assert.equal(BASE_FORM_POKEMON_IDS.has(createdJson.agent.avatarPokemonId), true);
      assert.equal(createdJson.agent.launchCwd, createdJson.agent.workspaceDir);
      await rejectCwd('PATCH', '/fe-specialist');
      assert.equal(agentsRepository.getAgent('fe-specialist')?.launchCwd, createdJson.agent.workspaceDir);
      assert.equal(createdJson.agent.alive, true);
      assert.equal(createdJson.agent.busy, true);
      assert.equal(createdJson.agent.projects.length, 1);
      assert.equal(createdJson.agent.projects[0].projectId, 'proj-alpha');
      assert.equal(createdJson.agent.projects[0].projectTitle, 'Alpha 核心项目');
      assert.equal(createdJson.agent.projects[0].memberRole, 'dev');
      assert.ok(fs.existsSync(path.join(createdJson.agent.workspaceDir, 'AGENTS.md')));
      assert.ok(fs.existsSync(path.join(createdJson.agent.workspaceDir, 'memory.md')));

      // 2. GET /api/agents?scope=all aggregates local + remote node agents.
      const listAllRes = await fetch(`${server.baseUrl}/api/agents?scope=all`);
      assert.equal(listAllRes.status, 200);
      const listAllJson = (await listAllRes.json()) as {
        agents: Array<{ id: string; nodeId: string; alive: boolean }>;
        nodes: Array<{ nodeId: string; reachable: boolean }>;
      };
      assert.equal(listAllJson.agents.length, 2);
      assert.ok(listAllJson.agents.some((a) => a.id === 'fe-specialist' && a.nodeId === 'node-self' && a.alive));
      assert.ok(listAllJson.agents.some((a) => a.id === 'win-gpu-trainer' && a.nodeId === 'node-win-1'));
      assert.equal(listAllJson.nodes.length, 2);
      assert.equal(listAllJson.nodes[1].reachable, true);

      // 3. PATCH /api/agents/:id updates name, everstone, status, while rejecting attempts to swap an already-bound Pokémon partner (400 AVATAR_LOCKED).
      const lockedAvatarRes = await fetch(`${server.baseUrl}/api/agents/fe-specialist`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avatarPokemonId: 131 }),
      });
      assert.equal(lockedAvatarRes.status, 400);
      const lockedAvatarJson = (await lockedAvatarRes.json()) as { code?: string; error?: string };
      assert.equal(lockedAvatarJson.code, 'AVATAR_LOCKED');

      const patchRes = await fetch(`${server.baseUrl}/api/agents/fe-specialist`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '前端架构师',
          isCoordinator: true,
          everstone: true,
        }),
      });
      assert.equal(patchRes.status, 200);
      const patchedJson = (await patchRes.json()) as {
        agent: { name: string; isCoordinator: boolean; avatarPokemonId: number; everstone: boolean };
      };
      assert.equal(patchedJson.agent.name, '前端架构师');
      assert.equal(patchedJson.agent.isCoordinator, false);
      assert.equal('role' in patchedJson.agent, false);
      assert.equal(patchedJson.agent.avatarPokemonId, createdJson.agent.avatarPokemonId);
      assert.equal(patchedJson.agent.everstone, true);

      // 4. GET/PUT /api/agents/:id/files reads and saves AGENTS.md & memory.md safely.
      const filesRes = await fetch(`${server.baseUrl}/api/agents/fe-specialist/files`);
      assert.equal(filesRes.status, 200);
      const filesJson = (await filesRes.json()) as {
        files: Array<{ name: string }>;
        agentsMd: string;
        memoryMd: string;
      };
      assert.ok(filesJson.files.some((f) => f.name === 'AGENTS.md'));
      assert.ok(filesJson.agentsMd.includes('自主维护子任务'));
      assert.ok(filesJson.agentsMd.includes('in_review'));
      assert.ok(filesJson.agentsMd.includes('SUMMARY.md'));
      assert.ok(filesJson.agentsMd.includes('不刷屏建碎片卡片'));
      assert.ok(filesJson.agentsMd.includes('长期记忆沉淀规范'));
      assert.ok(filesJson.agentsMd.includes('`user`（用户画像与偏好）'));
      assert.ok(filesJson.agentsMd.includes('`feedback`（纠偏与确认规范）'));
      assert.ok(filesJson.agentsMd.includes('`project`（高层项目决策与约束）'));
      assert.ok(filesJson.agentsMd.includes('`reference`（外部系统与资料索引）'));
      assert.ok(filesJson.agentsMd.includes('严格负面清单'));
      assert.ok(filesJson.agentsMd.includes('明文 API Key / Token / 密码'));

      assert.ok(filesJson.memoryMd.includes('## 用户画像与偏好（User）'));
      assert.ok(filesJson.memoryMd.includes('## 纠偏与确认规范（Feedback）'));
      assert.ok(filesJson.memoryMd.includes('## 高层项目决策与约束（Project）'));
      assert.ok(filesJson.memoryMd.includes('## 外部系统与资料索引（Reference）'));
      assert.ok(filesJson.memoryMd.includes('沉淀红线'));
      assert.ok(filesJson.memoryMd.includes('明文 API Key / Token / 密码'));

      const putMemRes = await fetch(`${server.baseUrl}/api/agents/fe-specialist/files/memory.md`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: '# 更新后的长期记忆\n- 已掌握 FRIDAY 2.0\n' }),
      });
      assert.equal(putMemRes.status, 200);

      const getMemRes = await fetch(`${server.baseUrl}/api/agents/fe-specialist/files/memory.md`);
      assert.equal(getMemRes.status, 200);
      const memJson = (await getMemRes.json()) as { content: string };
      assert.ok(memJson.content.includes('已掌握 FRIDAY 2.0'));

      // Path traversal attempt is rejected.
      const escapeRes = await fetch(`${server.baseUrl}/api/agents/fe-specialist/files/..%2Fsecret.txt`);
      assert.equal(escapeRes.status, 400);
    } finally {
      await server.close();
      await remoteServer.close();
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('manages the shared template via /api/agents/templates, assembles AGENTS.md on agent creation without mutating existing agents, and aggregates archivedProjects & assignedTasks', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agents-templates-'));
    const { db, tasksRepository, agentsRepository, syncService } = createMemoryRepos();
    syncService.applySyncOps(
      [
        {
          originPeerId: 'node-win-tpl',
          originEpoch: 'ep-win-tpl',
          originSeq: 1,
          hlc: '0000000000001_0000_node-win-tpl',
          domain: 'agent',
          entityKey: 'node-win-tpl:win-legacy',
          opType: 'upsert',
          payload: {
            ownerPeerId: 'node-win-tpl',
            agentId: 'win-legacy',
            name: 'Win 老版本人员',
            isCoordinator: false,
            avatarPokemonId: 6,
            level: 1,
            exp: 0,
            totalTokens: 0,
            everstone: false,
            status: 'active',
            boundSessionId: null,
            provider: 'codex',
            rev: 1,
            deletedAt: null,
          },
        },
        {
          originPeerId: 'node-win-tpl',
          originEpoch: 'ep-win-tpl',
          originSeq: 2,
          hlc: '0000000000002_0000_node-win-tpl',
          domain: 'agent',
          entityKey: 'node-win-tpl:win-v2',
          opType: 'upsert',
          payload: {
            ownerPeerId: 'node-win-tpl',
            agentId: 'win-v2',
            name: 'Win 新版本人员',
            isCoordinator: false,
            avatarPokemonId: 150,
            level: 1,
            exp: 0,
            totalTokens: 0,
            everstone: false,
            status: 'active',
            boundSessionId: null,
            provider: 'agy',
            rev: 1,
            deletedAt: null,
          },
        },
        {
          originPeerId: 'node-win-tpl',
          originEpoch: 'ep-win-tpl',
          originSeq: 3,
          hlc: '0000000000003_0000_node-win-tpl',
          domain: 'task',
          entityKey: 'node-win-tpl:win-old-proj',
          opType: 'upsert',
          payload: {
            ownerPeerId: 'node-win-tpl',
            taskId: 'win-old-proj',
            title: 'Win 历史项目',
            description: '',
            status: 'archived',
            priority: 'medium',
            repos: [],
            avatar: null,
            avatarPokemonId: null,
            projectChannelId: null,
            rev: 1,
            deletedAt: null,
          },
        },
        {
          originPeerId: 'node-win-tpl',
          originEpoch: 'ep-win-tpl',
          originSeq: 4,
          hlc: '0000000000004_0000_node-win-tpl',
          domain: 'task_member',
          entityKey: 'node-win-tpl:win-old-proj:node-win-tpl:win-v2',
          opType: 'upsert',
          payload: {
            projectOwnerPeerId: 'node-win-tpl',
            projectId: 'win-old-proj',
            agentOwnerPeerId: 'node-win-tpl',
            agentId: 'win-v2',
            memberRole: 'dev',
            joinedAt: '2026-12-01T00:00:00.000Z',
            unboundAt: null,
            rev: 1,
            deletedAt: null,
          },
        },
        {
          originPeerId: 'node-win-tpl',
          originEpoch: 'ep-win-tpl',
          originSeq: 5,
          hlc: '0000000000005_0000_node-win-tpl',
          domain: 'subtask',
          entityKey: 'node-win-tpl:win-sub-1',
          opType: 'upsert',
          payload: {
            ownerPeerId: 'node-win-tpl',
            subtaskId: 'win-sub-1',
            parentTaskId: 'win-old-proj',
            title: 'Win 子任务',
            status: 'in_progress',
            priority: 'high',
            assigneePeerId: 'node-win-tpl',
            assigneeAgentId: 'win-v2',
            rev: 1,
            deletedAt: null,
          },
        },
      ],
      { isReplay: true },
    );

    // Mock remote node returning 1 legacy agent (missing archivedProjects/assignedTasks) + 1 v2 agent (with both).
    const remoteApp = express();
    remoteApp.get('/api/agents', (_req, res) => {
      res.json({
        agents: [
          {
            id: 'win-legacy',
            nodeId: 'local',
            name: 'Win 老版本人员',
            isCoordinator: false,
            provider: 'codex',
            sessionId: null,
            avatarPokemonId: 6,
            workspaceDir: 'D:/wb/agents/win-legacy',
            launchCwd: 'D:/wb/agents/win-legacy',
            status: 'active',
            createdAt: '2026-12-05T00:00:00.000Z',
            updatedAt: '2026-12-05T00:00:00.000Z',
            projects: [],
          },
          {
            id: 'win-v2',
            nodeId: 'local',
            name: 'Win 新版本人员',
            isCoordinator: false,
            provider: 'agy',
            sessionId: null,
            avatarPokemonId: 150,
            workspaceDir: 'D:/wb/agents/win-v2',
            launchCwd: 'D:/wb/agents/win-v2',
            status: 'active',
            createdAt: '2026-12-05T00:00:00.000Z',
            updatedAt: '2026-12-05T00:00:00.000Z',
            projects: [],
            archivedProjects: [
              {
                projectId: 'win-old-proj',
                projectNodeId: 'node-win-tpl',
                projectTitle: '旧训练项目',
                projectStatus: 'archived',
                memberRole: 'dev',
                joinedAt: '2026-12-01T00:00:00.000Z',
                unboundAt: '2026-12-03T00:00:00.000Z',
              },
            ],
            assignedTasks: [
              {
                id: 'win-sub-1',
                nodeId: 'node-win-tpl',
                parentId: 'win-proj-1',
                parentTitle: '视觉模型优化',
                title: '导出 ONNX',
                status: 'in_review',
                priority: 'high',
                updatedAt: '2026-12-05T10:00:00.000Z',
              },
            ],
          },
        ],
        nodes: [],
        queriedAt: new Date().toISOString(),
      });
    });
    const remoteServer = await startHttpServer(remoteApp);

    const service = createAgentsService({
      workbenchRoot: root,
      agentsRepository,
      tasksRepository,
      syncService,
      nodeName: 'Mac-Hub',
      broadcast: () => undefined,
      listAllPtySnapshots: () => [],
      nodesService: {
        getSelfId: () => 'node-self',
        isPeerOnline: (pid) => pid === 'node-win-tpl',
        listStoredRemoteNodes: () => [
          {
            id: 'node-win-tpl',
            peerId: 'node-win-tpl',
            name: 'Win工作机',
            url: remoteServer.baseUrl,
            token: 'tok-tpl',
            insecureTls: false,
            createdAt: '2026-12-05T00:00:00.000Z',
            updatedAt: '2026-12-05T00:00:00.000Z',
          },
        ],
      },
    });

    const app = express();
    app.use(express.json());
    app.use('/api/agents', createAgentsRouter(service));
    const server = await startHttpServer(app);

    try {
      const tplRes = await fetch(`${server.baseUrl}/api/agents/templates`);
      assert.equal(tplRes.status, 200);
      const tplJson = (await tplRes.json()) as {
        globalTemplate: { id: string; content: string };
      };
      assert.equal(tplJson.globalTemplate.id, '__global__');
      assert.deepEqual(Object.keys(tplJson), ['globalTemplate']);
      assert.deepEqual(Object.keys(tplJson.globalTemplate).sort(), ['content', 'createdAt', 'id', 'updatedAt']);
      // 2. Create an initial agent BEFORE template modifications to verify old agents' AGENTS.md stay untouched.
      const oldAgentRes = await fetch(`${server.baseUrl}/api/agents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'old-be', name: '老全栈' }),
      });
      assert.equal(oldAgentRes.status, 201);
      const oldAgentsMdPath = path.join(root, 'agents', 'old-be', 'AGENTS.md');
      const oldAgentsMdBefore = fs.readFileSync(oldAgentsMdPath, 'utf8');
      assert.ok(oldAgentsMdBefore.includes('通用协作规范'));

      const putGlobalRes = await fetch(`${server.baseUrl}/api/agents/templates/global`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: '新版全局通用规范：必须跑完单测再推 in_review。' }),
      });
      assert.equal(putGlobalRes.status, 200);

      const obsolete = await fetch(`${server.baseUrl}/api/agents/templates/roles`, { method: 'POST' });
      assert.equal(obsolete.status, 404);
      const dataAgentRes = await fetch(`${server.baseUrl}/api/agents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'data-eng-1',
          name: '数仓一号',
          isCoordinator: true,
          extraInstructions: '优先关注增量 Parquet 校验。',
        }),
      });
      assert.equal(dataAgentRes.status, 201);
      const dataAgentsMd = fs.readFileSync(path.join(root, 'agents', 'data-eng-1', 'AGENTS.md'), 'utf8');
      assert.ok(dataAgentsMd.includes('新版全局通用规范：必须跑完单测再推 in_review。'));
      assert.doesNotMatch(dataAgentsMd, /职能|总控/);
      assert.equal(service.readAgent('data-eng-1')?.isCoordinator, false);
      assert.ok(dataAgentsMd.includes('优先关注增量 Parquet 校验。'));
      // Older agent's AGENTS.md must remain completely untouched!
      assert.equal(fs.readFileSync(oldAgentsMdPath, 'utf8'), oldAgentsMdBefore);

      // Create an agent with explicit agentsMdOverride -> writes verbatim.
      const overrideAgentRes = await fetch(`${server.baseUrl}/api/agents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'custom-override',
          name: '特化人员',
          agentsMdOverride: '# 完全自定义 AGENTS.md\n原样落盘\n',
        }),
      });
      assert.equal(overrideAgentRes.status, 201);
      assert.equal(
        fs.readFileSync(path.join(root, 'agents', 'custom-override', 'AGENTS.md'), 'utf8'),
        '# 完全自定义 AGENTS.md\n原样落盘\n',
      );

      assert.equal((await fetch(`${server.baseUrl}/api/agents/data-eng-1`)).status, 200);

      // 4. Verify `archivedProjects` & `assignedTasks` aggregation on GET /api/agents/:id and GET /api/agents?scope=all!
      tasksRepository.createTask({
        id: 'proj-active',
        title: '活跃核心项目',
        status: 'in_progress',
        taskDir: path.join(root, 'tasks', 'proj-active'),
      });
      tasksRepository.createTask({
        id: 'proj-unbound',
        title: '已离组历史项目',
        status: 'in_progress',
        taskDir: path.join(root, 'tasks', 'proj-unbound'),
      });
      tasksRepository.createTask({
        id: 'proj-archived',
        title: '已归档历史项目',
        status: 'archived',
        taskDir: path.join(root, 'tasks', 'proj-archived'),
      });
      tasksRepository.createTask({
        id: 'sub-assigned-1',
        title: '补齐双层模板单测',
        parentId: 'proj-active',
        status: 'in_review',
        priority: 'high',
        assigneeAgentId: 'old-be',
        taskDir: path.join(root, 'tasks', 'sub-assigned-1'),
      });
      tasksRepository.createTask({
        id: 'top-assigned-2',
        title: '独立运维巡检',
        status: 'todo',
        priority: 'medium',
        assigneeAgentId: 'old-be',
        taskDir: path.join(root, 'tasks', 'top-assigned-2'),
      });

      agentsRepository.bindProjectMember({
        projectId: 'proj-active',
        agentId: 'old-be',
        memberRole: 'dev',
        joinedAt: '2026-12-01T00:00:00.000Z',
      });
      agentsRepository.bindProjectMember({
        projectId: 'proj-unbound',
        agentId: 'old-be',
        memberRole: 'dev',
        joinedAt: '2026-12-01T00:00:00.000Z',
      });
      agentsRepository.unbindProjectMember({
        projectId: 'proj-unbound',
        agentId: 'old-be',
        unboundAt: '2026-12-04T12:00:00.000Z',
      });
      agentsRepository.bindProjectMember({
        projectId: 'proj-archived',
        agentId: 'old-be',
        memberRole: 'pm',
        joinedAt: '2026-12-02T00:00:00.000Z',
      });

      const profileRes = await fetch(`${server.baseUrl}/api/agents/old-be`);
      assert.equal(profileRes.status, 200);
      const profileJson = (await profileRes.json()) as {
        agent: {
          projects: Array<{ projectId: string }>;
          archivedProjects: Array<{ projectId: string; projectTitle: string; unboundAt: string | null }>;
          assignedTasks: Array<{ id: string; parentId: string | null; parentTitle: string | null; status: string }>;
        };
      };
      assert.deepEqual(profileJson.agent.projects.map((p) => p.projectId), ['proj-active']);
      assert.deepEqual(
        profileJson.agent.archivedProjects.map((p) => p.projectId),
        ['proj-unbound', 'proj-archived'],
      );
      assert.equal(profileJson.agent.archivedProjects[0].unboundAt, '2026-12-04T12:00:00.000Z');
      assert.equal(profileJson.agent.archivedProjects[1].unboundAt, null);
      assert.equal(profileJson.agent.assignedTasks.length, 2);
      const subAssigned = profileJson.agent.assignedTasks.find((t) => t.id === 'sub-assigned-1');
      assert.ok(subAssigned);
      assert.equal(subAssigned.parentId, 'proj-active');
      assert.equal(subAssigned.parentTitle, '活跃核心项目');
      assert.equal(subAssigned.status, 'in_review');

      // Remote aggregation (?scope=all) passes through v2 archivedProjects/assignedTasks and defaults legacy to [].
      const scopeAllRes = await fetch(`${server.baseUrl}/api/agents?scope=all`);
      assert.equal(scopeAllRes.status, 200);
      const scopeAllJson = (await scopeAllRes.json()) as {
        agents: Array<{
          id: string;
          archivedProjects: unknown[];
          assignedTasks: unknown[];
        }>;
      };
      const winLegacy = scopeAllJson.agents.find((a) => a.id === 'win-legacy');
      const winV2 = scopeAllJson.agents.find((a) => a.id === 'win-v2');
      assert.ok(winLegacy);
      assert.deepEqual(winLegacy.archivedProjects, []);
      assert.deepEqual(winLegacy.assignedTasks, []);
      assert.ok(winV2);
      assert.equal(winV2.archivedProjects.length, 1);
      assert.equal(winV2.assignedTasks.length, 1);

      // 5. Cross-node borrowed project reverse merge:
      //    When Mac Hub borrows Win agent `win-v2` into local active & archived projects,
      //    GET /api/agents?scope=all merges both active and archived Mac projects onto `win-v2`
      //    while keeping `win-v2`'s native Win projects intact and deduplicated by (projectNodeId, projectId).
      tasksRepository.createTask({
        id: 'adas-dev',
        title: 'ADAS 开发',
        status: 'in_progress',
        taskDir: path.join(root, 'tasks', 'adas-dev'),
      });
      tasksRepository.createTask({
        id: 'mac-retired-borrow',
        title: 'Mac 历史借调项目',
        status: 'in_progress',
        taskDir: path.join(root, 'tasks', 'mac-retired-borrow'),
      });
      agentsRepository.bindProjectMember({
        projectId: 'adas-dev',
        agentId: 'win-v2',
        agentNodeId: 'node-win-tpl',
        memberRole: 'member',
        joinedAt: '2026-12-06T01:00:00.000Z',
      });
      agentsRepository.bindProjectMember({
        projectId: 'mac-retired-borrow',
        agentId: 'win-v2',
        agentNodeId: 'node-win-tpl',
        memberRole: 'member',
        joinedAt: '2026-12-05T01:00:00.000Z',
      });
      agentsRepository.unbindProjectMember({
        projectId: 'mac-retired-borrow',
        agentId: 'win-v2',
        unboundAt: '2026-12-06T02:00:00.000Z',
      });

      const borrowedRes = await fetch(`${server.baseUrl}/api/agents?scope=all`);
      assert.equal(borrowedRes.status, 200);
      const borrowedJson = (await borrowedRes.json()) as {
        agents: Array<{
          id: string;
          nodeId: string;
          projects: Array<{ projectId: string; projectNodeId: string; projectTitle: string }>;
          archivedProjects: Array<{ projectId: string; projectNodeId: string; projectTitle: string }>;
        }>;
      };
      const mergedWinV2 = borrowedJson.agents.find((a) => a.id === 'win-v2' && a.nodeId === 'node-win-tpl');
      assert.ok(mergedWinV2);
      assert.deepEqual(
        mergedWinV2.projects.map((p) => [p.projectNodeId, p.projectId, p.projectTitle]),
        [['node-self', 'adas-dev', 'ADAS 开发']],
      );
      assert.deepEqual(
        mergedWinV2.archivedProjects.map((p) => [p.projectNodeId, p.projectId]),
        [
          ['node-win-tpl', 'win-old-proj'],
          ['node-self', 'mac-retired-borrow'],
        ],
      );
    } finally {
      await server.close();
      await remoteServer.close();
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('collects non-cached CLI tokens monotonically, assigns base-form starters by default, enforces lifelong avatar lock, supports everstone toggle, and evolves via POST /api/agents/:id/evolve', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agents-evolve-'));
    const { db, agentsRepository, tasksRepository } = createMemoryRepos();
    const tokenLedger = new Map<string, number>();
    const broadcasts: Array<Record<string, unknown>> = [];
    const onUpdatedCalls: Array<{ agent: AgentRecord; previous: WorkbenchAgentDbRecord }> = [];

    const service = createAgentsService({
      workbenchRoot: root,
      agentsRepository,
      tasksRepository,
      nodeName: 'MacBook-Pro',
      broadcast: (payload) => broadcasts.push(payload),
      listAllPtySnapshots: () => [],
      ensureClaudeProjectTrusted: () => true,
      collectSessionTokens: async ({ provider, sessionId }) => {
        const key = `${provider}:${sessionId}`;
        return tokenLedger.has(key) ? tokenLedger.get(key)! : null;
      },
      getOnAgentUpdated: () => (agent, previous) => {
        onUpdatedCalls.push({ agent, previous });
      },
    });
    const app = express();
    app.use(express.json());
    app.use('/api/agents', createAgentsRouter(service));
    const server = await startHttpServer(app);

    try {
      // 1. Default starter assignment without explicit `avatarPokemonId` picks a 1st-stage base form.
      const defaultStarter = await service.createAgent({
        id: 'starter-auto',
        name: '自动初始伙伴',
        provider: 'agy',
      });
      assert.ok(defaultStarter.avatarPokemonId != null);
      assert.equal(BASE_FORM_POKEMON_IDS.has(defaultStarter.avatarPokemonId), true);

      // 2. Explicit Squirtle (#7) + Eevee (#133) creation preserves chosen starters.
      const squirtle = await service.createAgent({
        id: 'eng-squirtle',
        name: '工程 1 号',
        provider: 'agy',
        sessionId: 'sess-sq-1',
        avatarPokemonId: 7,
      });
      assert.equal(squirtle.avatarPokemonId, 7);
      assert.equal(squirtle.level, 1);
      assert.equal(squirtle.expTokens, 0);
      assert.deepEqual(squirtle.availableEvolutions, []);

      await service.createAgent({
        id: 'eng-eevee',
        name: '工程伊布',
        provider: 'claude',
        sessionId: 'sess-eevee-1',
        avatarPokemonId: 133,
      });

      // 3. Lifelong partner lock: PATCH trying to change or clear an existing avatar fails with 400 AVATAR_LOCKED.
      const swapRes = await fetch(`${server.baseUrl}/api/agents/eng-squirtle`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avatarPokemonId: 4 }),
      });
      assert.equal(swapRes.status, 400);
      const swapBody = (await swapRes.json()) as { code: string; error: string };
      assert.equal(swapBody.code, 'AVATAR_LOCKED');
      assert.match(swapBody.error, /伙伴精灵选定后终身绑定/);

      const clearRes = await fetch(`${server.baseUrl}/api/agents/eng-squirtle`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avatarPokemonId: null }),
      });
      assert.equal(clearRes.status, 400);
      assert.equal(((await clearRes.json()) as { code: string }).code, 'AVATAR_LOCKED');

      // Idempotent PATCH passing the SAME avatarPokemonId succeeds.
      const sameRes = await fetch(`${server.baseUrl}/api/agents/eng-squirtle`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avatarPokemonId: 7, name: '工程 1 号 · 杰尼龟' }),
      });
      assert.equal(sameRes.status, 200);

      // 4. Token collection & progression hydration on GET /api/agents and GET /api/agents/:id.
      //    5.394M tokens -> 2,697 EXP -> Lv.12 under 18*L^2 (below Lv.16 -> cannot evolve yet).
      tokenLedger.set('agy:sess-sq-1', 5_394_000);
      const listRes1 = await fetch(`${server.baseUrl}/api/agents`);
      assert.equal(listRes1.status, 200);
      const list1 = (await listRes1.json()) as { agents: AgentRecord[] };
      const sqLv12 = list1.agents.find((a) => a.id === 'eng-squirtle')!;
      assert.equal(sqLv12.expTokens, 5_394_000);
      assert.equal(sqLv12.exp, 2_697);
      assert.equal(sqLv12.level, 12);
      assert.equal(sqLv12.currentLevelExp, 2_592);
      assert.equal(sqLv12.nextLevelExp, 3_042);
      assert.equal(sqLv12.isMaxLevel, false);
      assert.deepEqual(sqLv12.availableEvolutions, []);

      // Attempting to evolve before Lv.16 fails with 400 EVOLUTION_NOT_AVAILABLE.
      const earlyEvolveRes = await fetch(`${server.baseUrl}/api/agents/eng-squirtle/evolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(earlyEvolveRes.status, 400);
      assert.equal(((await earlyEvolveRes.json()) as { code: string }).code, 'EVOLUTION_NOT_AVAILABLE');

      // 5. Tokens grow to 9.22M -> 4,610 EXP -> Lv.16 -> Squirtle unlocks Wartortle (#8)!
      //    Verify monotonic accumulation (re-reading same tokens never double-counts).
      tokenLedger.set('agy:sess-sq-1', 9_220_000);
      const getRes1 = await fetch(`${server.baseUrl}/api/agents/eng-squirtle`);
      assert.equal(getRes1.status, 200);
      const sqLv16 = ((await getRes1.json()) as { agent: AgentRecord }).agent;
      assert.equal(sqLv16.expTokens, 9_220_000);
      assert.equal(sqLv16.level, 16);
      assert.deepEqual(sqLv16.availableEvolutions, [{ to: 8, minLevel: 16, trigger: 'level-up' }]);

      // Re-reading does not double-count
      const getRes2 = await fetch(`${server.baseUrl}/api/agents/eng-squirtle`);
      assert.equal(((await getRes2.json()) as { agent: AgentRecord }).agent.expTokens, 9_220_000);

      // 6. Equipping Everstone hides availableEvolutions and blocks POST /evolve.
      const equipRes = await fetch(`${server.baseUrl}/api/agents/eng-squirtle`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ everstone: true }),
      });
      assert.equal(equipRes.status, 200);
      const sqLocked = ((await equipRes.json()) as { agent: AgentRecord }).agent;
      assert.equal(sqLocked.everstone, true);
      assert.deepEqual(sqLocked.availableEvolutions, []);

      const blockedEvolveRes = await fetch(`${server.baseUrl}/api/agents/eng-squirtle/evolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(blockedEvolveRes.status, 400);
      assert.equal(((await blockedEvolveRes.json()) as { code: string }).code, 'EVOLUTION_NOT_AVAILABLE');

      // 7. Removing Everstone & evolving single-branch Squirtle (omitting targetPokemonId auto-selects #8).
      await fetch(`${server.baseUrl}/api/agents/eng-squirtle`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ everstone: false }),
      });
      broadcasts.length = 0;
      onUpdatedCalls.length = 0;

      const evolveRes = await fetch(`${server.baseUrl}/api/agents/eng-squirtle/evolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(evolveRes.status, 200);
      const evolveJson = (await evolveRes.json()) as {
        ok: boolean;
        fromPokemonId: number;
        toPokemonId: number;
        agent: AgentRecord;
      };
      assert.equal(evolveJson.ok, true);
      assert.equal(evolveJson.fromPokemonId, 7);
      assert.equal(evolveJson.toPokemonId, 8);
      assert.equal(evolveJson.agent.avatarPokemonId, 8);
      assert.deepEqual(evolveJson.agent.availableEvolutions, []);
      assert.ok(broadcasts.some((b) => b.type === 'agents_updated' && b.agentId === 'eng-squirtle'));
      assert.equal(onUpdatedCalls.length, 1);
      assert.equal(onUpdatedCalls[0].previous.avatarPokemonId, 7);
      assert.equal(onUpdatedCalls[0].agent.avatarPokemonId, 8);

      // 8. Multi-branch Eevee (#133) at Lv.20 (16M tokens):
      //    - Omitting targetPokemonId -> 400 EVOLUTION_NOT_AVAILABLE
      //    - Picking Lv.32 Vaporeon (#134) at Lv.20 -> 400 EVOLUTION_NOT_AVAILABLE
      //    - Picking Lv.20 Umbreon (#197) -> 200 ok!
      tokenLedger.set('claude:sess-eevee-1', 16_000_000);
      const eeveeNoTarget = await fetch(`${server.baseUrl}/api/agents/eng-eevee/evolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(eeveeNoTarget.status, 400);
      assert.equal(((await eeveeNoTarget.json()) as { code: string }).code, 'EVOLUTION_NOT_AVAILABLE');

      const eeveeTooHigh = await fetch(`${server.baseUrl}/api/agents/eng-eevee/evolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetPokemonId: 134 }),
      });
      assert.equal(eeveeTooHigh.status, 400);

      const eeveeUmbreon = await fetch(`${server.baseUrl}/api/agents/eng-eevee/evolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetPokemonId: 197 }),
      });
      assert.equal(eeveeUmbreon.status, 200);
      const eeveeJson = (await eeveeUmbreon.json()) as {
        ok: boolean;
        fromPokemonId: number;
        toPokemonId: number;
        agent: AgentRecord;
      };
      assert.equal(eeveeJson.ok, true);
      assert.equal(eeveeJson.fromPokemonId, 133);
      assert.equal(eeveeJson.toPokemonId, 197);
      assert.equal(eeveeJson.agent.avatarPokemonId, 197);
    } finally {
      await server.close();
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('prevents Chinese+digit slug degradation in slugifyAgentId and pre-trusts Claude workspace on createAgent/updateAgent', async () => {
    // 1. Chinese + digit names must NOT degrade to pure digits like "2" or "123".
    const xiaoxin2 = slugifyAgentId('小新2号');
    const eng2 = slugifyAgentId('工程 2 号');
    const test123 = slugifyAgentId('测试123');
    const shortMixed = slugifyAgentId('小新A');
    const pureChinese = slugifyAgentId('小新');

    assert.match(xiaoxin2, /^agent-[0-9a-f]{6}$/);
    assert.match(eng2, /^agent-[0-9a-f]{6}$/);
    assert.match(test123, /^agent-[0-9a-f]{6}$/);
    assert.match(shortMixed, /^agent-[0-9a-f]{6}$/);
    assert.match(pureChinese, /^agent-[0-9a-f]{6}$/);
    assert.notEqual(xiaoxin2, eng2, 'distinct Chinese+digit names must produce distinct fallback slugs');
    assert.equal(slugifyAgentId('小新2号'), xiaoxin2, 'fallback slug should be deterministic for the same name');

    // Normal ASCII slugs remain preserved.
    assert.equal(slugifyAgentId('fe-specialist'), 'fe-specialist');
    assert.equal(slugifyAgentId('QA'), 'qa');
    assert.equal(slugifyAgentId('Friday High'), 'friday-high');

    // 2. Creating a claude agent calls ensureClaudeProjectTrusted(launchCwd); agy does not.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agents-claude-trust-'));
    const customCwd = path.join(root, 'custom-claude-cwd');
    fs.mkdirSync(customCwd, { recursive: true });
    const { db, agentsRepository, tasksRepository } = createMemoryRepos();
    const trustedDirs: string[] = [];

    try {
      const service = createAgentsService({
        workbenchRoot: root,
        agentsRepository,
        tasksRepository,
        broadcast: () => undefined,
        listAllPtySnapshots: () => [],
        ensureClaudeProjectTrusted: (cwd) => {
          trustedDirs.push(cwd);
          return true;
        },
      });

      const agyAgent = await service.createAgent({
        name: '小新2号',
        provider: 'agy',
      });
      assert.match(agyAgent.id, /^agent-[0-9a-f]{6}$/);
      assert.equal(trustedDirs.length, 0);

      const claudeAgent = await service.createAgent({
        name: '工程 2 号',
        provider: 'claude',
      });
      assert.match(claudeAgent.id, /^agent-[0-9a-f]{6}$/);
      assert.notEqual(claudeAgent.id, agyAgent.id);
      assert.ok(!trustedDirs.includes(path.resolve(customCwd)));
      assert.ok(trustedDirs.includes(path.resolve(claudeAgent.workspaceDir)));

      // Switching an existing agent to claude also pre-trusts its launchCwd.
      trustedDirs.length = 0;
      await service.updateAgent(agyAgent.id, { provider: 'claude' });
      assert.deepEqual(trustedDirs, [path.resolve(agyAgent.launchCwd)]);
    } finally {
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('auto-bootstraps default local coordinator (_friday) on fresh zero-session nodes, falls back on archived conflict, and never duplicates active coordinators', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agents-ensure-coord-'));
    const { db, agentsRepository, tasksRepository } = createMemoryRepos();
    try {
      const service = createAgentsService({
        workbenchRoot: root,
        agentsRepository,
        tasksRepository,
        nodeName: 'Win-Fresh-Node',
        broadcast: () => undefined,
        listAllPtySnapshots: () => [],
      });

      // 1. Fresh zero-session node: ensureStartupCoordinator auto-bootstraps active `_friday` coordinator.
      const firstBackfill = await service.ensureStartupCoordinator();
      assert.deepEqual(firstBackfill.createdAgentIds, ['_friday']);

      const coord = await service.readAgent('_friday');
      assert.ok(coord);
      assert.equal(coord.id, '_friday');
      assert.equal(coord.name, '星期五');
      assert.equal(coord.isCoordinator, true);
      assert.equal(coord.provider, 'agy');
      assert.equal(coord.avatarPokemonId, null);
      assert.equal(coord.sessionId, null);
      assert.equal(coord.status, 'active');
      assert.equal(coord.launchCwd, coord.workspaceDir);
      assert.equal(fs.existsSync(path.join(root, 'tasks', '_friday')), false);
      assert.ok(fs.existsSync(path.join(coord.workspaceDir, 'AGENTS.md')));
      assert.ok(fs.existsSync(path.join(coord.workspaceDir, 'memory.md')));

      // 2. Repeated calls are strictly idempotent (zero duplicates).
      const secondBackfill = await service.ensureStartupCoordinator();
      assert.deepEqual(secondBackfill.createdAgentIds, []);
      const ensuredAgain = await service.ensureLocalCoordinatorAgent();
      assert.equal(ensuredAgain.created, false);
      assert.equal(ensuredAgain.agent.id, '_friday');
      assert.equal(agentsRepository.listAgents({ includeArchived: true }).length, 1);

      // 3. Conflict fallback: archiving `_friday` causes ensureLocalCoordinatorAgent() to create `friday` with avatarPokemonId=null.
      await service.updateAgent('_friday', { status: 'archived' });
      const fallbackCoord = await service.ensureLocalCoordinatorAgent();
      assert.equal(fallbackCoord.created, true);
      assert.equal(fallbackCoord.agent.id, 'friday');
      assert.equal(fallbackCoord.agent.isCoordinator, true);
      assert.equal(fallbackCoord.agent.avatarPokemonId, null);
      assert.equal(fallbackCoord.agent.sessionId, null);

      // 4. Existing active coordinator (e.g. Mac `friday-high` with #493) stays intact with ZERO duplicates.
      const macRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agents-mac-coord-'));
      const macRepos = createMemoryRepos();
      try {
        const macService = createAgentsService({
          workbenchRoot: macRoot,
          agentsRepository: macRepos.agentsRepository,
          tasksRepository: macRepos.tasksRepository,
          nodeName: 'Mac-Hub',
          broadcast: () => undefined,
          listAllPtySnapshots: () => [],
        });
        await macService.createAgent({
          id: 'friday-high',
          name: '星期五 · high',
          isCoordinator: true,
          provider: 'agy',
          avatarPokemonId: 493,
          sessionId: 'mac-high-sess',
        });

        const macBackfill = await macService.ensureStartupCoordinator();
        assert.deepEqual(macBackfill.createdAgentIds, []);
        const macCoord = await macService.ensureLocalCoordinatorAgent();
        assert.equal(macCoord.created, false);
        assert.equal(macCoord.agent.id, 'friday-high');
        assert.equal(macCoord.agent.avatarPokemonId, 493);
        assert.equal(macRepos.agentsRepository.listAgents({ includeArchived: true }).length, 1);
      } finally {
        macRepos.db.close();
        fs.rmSync(macRoot, { recursive: true, force: true });
      }
    } finally {
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('supports coordinator first-pick avatar + lifelong lock, POST /:agentId/reset-session, and DELETE /:agentId for archived agents only', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agents-v210-lifecycle-'));
    const { db, agentsRepository, tasksRepository } = createMemoryRepos();
    const broadcasts: Array<Record<string, unknown>> = [];
    const stoppedPtys: Array<{ provider: string; sessionId: string }> = [];

    tasksRepository.createTask({
      id: '_friday',
      title: '星期五',
      taskDir: path.join(root, 'tasks', '_friday'),
    });
    tasksRepository.createTask({
      id: 'proj-v210',
      title: 'v2.1.0 收口项目',
      taskDir: path.join(root, 'tasks', 'proj-v210'),
    });
    tasksRepository.createTask({
      id: 'sub-task-1',
      title: '分配给员工的子任务',
      parentId: 'proj-v210',
      assigneeAgentId: 'win-coord-custom',
      taskDir: path.join(root, 'tasks', 'proj-v210'),
    });

    const service = createAgentsService({
      workbenchRoot: root,
      agentsRepository,
      tasksRepository,
      nodeName: 'Mac-Test',
      broadcast: (payload) => broadcasts.push(payload),
      listAllPtySnapshots: () => [],
      stopManagedPtyForSession: (input) => {
        stoppedPtys.push(input);
        return true;
      },
    });

    const app = express();
    app.use(express.json());
    app.use('/api/agents', createAgentsRouter(service));
    const server = await startHttpServer(app);

    try {
      // 1. Auto-bootstrapped coordinator starts with avatarPokemonId=null; createAgent(isCoordinator=true) also defaults to null unless explicit.
      const ensured = await service.ensureLocalCoordinatorAgent();
      assert.equal(ensured.agent.avatarPokemonId, null);

      const customCoordinator = await service.createAgent({
        id: 'win-coord-custom', name: 'Win 总控', isCoordinator: true, provider: 'agy',
        sessionId: 'coord-sess-1', initialProjects: [{ projectId: 'proj-v210', memberRole: 'pm' }],
      });
      assert.equal(customCoordinator.avatarPokemonId, null);

      const explicitLegendaryRes = await fetch(`${server.baseUrl}/api/agents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'dialga-coord',
          name: '帝牙卢卡总控',
          isCoordinator: true,
          provider: 'agy',
          avatarPokemonId: 483,
        }),
      });
      assert.equal(explicitLegendaryRes.status, 201);
      const explicitLegendaryJson = (await explicitLegendaryRes.json()) as { agent: AgentRecord };
      assert.equal(explicitLegendaryJson.agent.avatarPokemonId, 483);

      // 2. First-pick PATCH when avatarPokemonId === null accepts any valid 1..1025 (including legendary #484);
      //    subsequent PATCH attempting to change it is blocked by 400 AVATAR_LOCKED!
      const firstPickRes = await fetch(`${server.baseUrl}/api/agents/win-coord-custom`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avatarPokemonId: 484 }),
      });
      assert.equal(firstPickRes.status, 200);
      const firstPickJson = (await firstPickRes.json()) as { agent: AgentRecord };
      assert.equal(firstPickJson.agent.avatarPokemonId, 484);

      const secondPickRes = await fetch(`${server.baseUrl}/api/agents/win-coord-custom`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avatarPokemonId: 487 }),
      });
      assert.equal(secondPickRes.status, 400);
      const secondPickJson = (await secondPickRes.json()) as { code?: string };
      assert.equal(secondPickJson.code, 'AVATAR_LOCKED');

      // 3. Seed EXP tokens & verify POST /:agentId/reset-session stops PTY, clears sessionId, unbinds task sessions,
      //    broadcasts agents_updated + tasks_updated, and preserves EXP/avatar/projects/workspace files.
      agentsRepository.recordSessionTokens('win-coord-custom', 'coord-sess-1', 42_000);
      broadcasts.length = 0;

      const resetRes = await fetch(`${server.baseUrl}/api/agents/win-coord-custom/reset-session`, {
        method: 'POST',
      });
      assert.equal(resetRes.status, 200);
      const resetJson = (await resetRes.json()) as { ok: boolean; agent: AgentRecord };
      assert.equal(resetJson.ok, true);
      assert.equal(resetJson.agent.sessionId, null);
      assert.equal(resetJson.agent.expTokens, 42_000);
      assert.equal(resetJson.agent.avatarPokemonId, 484);
      assert.equal(resetJson.agent.projects?.length, 1);
      assert.deepEqual(stoppedPtys, [{ provider: 'agy', sessionId: 'coord-sess-1' }]);
      assert.equal(tasksRepository.getTask('_friday')?.sessions.length, 0);
      assert.equal(tasksRepository.getTask('proj-v210')?.sessions.length, 0);
      assert.ok(broadcasts.some((b) => b.type === 'agents_updated' && b.agentId === 'win-coord-custom'));
      assert.ok(broadcasts.some((b) => b.type === 'tasks_updated'));
      assert.ok(fs.existsSync(path.join(resetJson.agent.workspaceDir, 'AGENTS.md')));
      assert.ok(fs.existsSync(path.join(resetJson.agent.workspaceDir, 'memory.md')));

      // 4. DELETE /:agentId refuses active agent with 400 AGENT_MUST_BE_ARCHIVED_BEFORE_DELETE.
      const deleteActiveRes = await fetch(`${server.baseUrl}/api/agents/win-coord-custom`, {
        method: 'DELETE',
      });
      assert.equal(deleteActiveRes.status, 400);
      const deleteActiveJson = (await deleteActiveRes.json()) as { code?: string };
      assert.equal(deleteActiveJson.code, 'AGENT_MUST_BE_ARCHIVED_BEFORE_DELETE');
      assert.ok(agentsRepository.getAgent('win-coord-custom'));

      // 5. Archiving an active agent automatically unbinds it from active projects (preserving archived project history),
      //    and subsequent DELETE /:agentId succeeds (200), cleans DB references, broadcasts agents_updated,
      //    and preserves workspace files on disk!
      const archiveRes = await fetch(`${server.baseUrl}/api/agents/win-coord-custom`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'archived' }),
      });
      assert.equal(archiveRes.status, 200);
      assert.equal(
        agentsRepository.listProjectMembers({ projectId: 'proj-v210', includeUnbound: false }).length,
        0,
        'archiving an agent must automatically unbind it from active projects',
      );

      broadcasts.length = 0;
      const deleteArchivedRes = await fetch(`${server.baseUrl}/api/agents/win-coord-custom`, {
        method: 'DELETE',
      });
      assert.equal(deleteArchivedRes.status, 200);
      const deleteArchivedJson = (await deleteArchivedRes.json()) as { ok: boolean; agentId: string };
      assert.deepEqual(deleteArchivedJson, { ok: true, agentId: 'win-coord-custom' });
      assert.equal(agentsRepository.getAgent('win-coord-custom'), null);
      assert.equal(
        agentsRepository.listProjectMembers({ projectId: 'proj-v210', includeUnbound: true }).length,
        0,
      );
      assert.equal(tasksRepository.getTask('sub-task-1')?.assigneeAgentId, null);
      assert.ok(broadcasts.some((b) => b.type === 'agents_updated' && b.agentId === 'win-coord-custom'));
      assert.ok(fs.existsSync(path.join(resetJson.agent.workspaceDir, 'AGENTS.md')));
      assert.ok(fs.existsSync(path.join(resetJson.agent.workspaceDir, 'memory.md')));
    } finally {
      await server.close();
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('auto-detects local coordinator provider priority (agy -> claude -> codex -> agy) and pre-trusts launchCwd when only claude CLI is installed', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agents-cli-detect-'));
    const fakeBinDir = path.join(root, 'fake-bin');
    fs.mkdirSync(fakeBinDir, { recursive: true });
    const fakeClaudeBin = path.join(fakeBinDir, process.platform === 'win32' ? 'claude.cmd' : 'claude');
    fs.writeFileSync(fakeClaudeBin, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\nexit 0\n', 'utf8');
    if (process.platform !== 'win32') {
      fs.chmodSync(fakeClaudeBin, 0o755);
    }

    const previousPath = process.env.PATH;
    const previousWinPath = process.env.Path;
    const { db, agentsRepository, tasksRepository } = createMemoryRepos();
    const trustedDirs: string[] = [];

    try {
      // 1. Real PATH probe with ONLY `claude` installed -> provider === 'claude' and launchCwd pre-trusted.
      process.env.PATH = fakeBinDir;
      if (process.platform === 'win32') {
        process.env.Path = fakeBinDir;
      }

      const claudeOnlyService = createAgentsService({
        workbenchRoot: root,
        agentsRepository,
        tasksRepository,
        nodeName: 'Linux-Claude-Only',
        broadcast: () => undefined,
        listAllPtySnapshots: () => [],
        probeProviders: async () => ({
          providers: [
            { provider: 'agy', installed: false, binaryPath: null, version: null, supportsManagedAgent: true },
            { provider: 'claude', installed: true, binaryPath: fakeClaudeBin, version: '1.0.0', supportsManagedAgent: true },
            { provider: 'codex', installed: false, binaryPath: null, version: null, supportsManagedAgent: true },
            { provider: 'opencode', installed: false, binaryPath: null, version: null, supportsManagedAgent: true },
            { provider: 'pi', installed: false, binaryPath: null, version: null, supportsManagedAgent: true },
            { provider: 'gemini', installed: false, binaryPath: null, version: null, supportsManagedAgent: true },
          ],
          probedAt: new Date().toISOString(),
          cached: false,
        }),
        ensureClaudeProjectTrusted: (cwd) => {
          trustedDirs.push(cwd);
          return true;
        },
      });

      const ensuredClaude = await claudeOnlyService.ensureLocalCoordinatorAgent();
      assert.equal(ensuredClaude.created, true);
      assert.equal(ensuredClaude.agent.id, '_friday');
      assert.equal(ensuredClaude.agent.provider, 'claude');
      assert.equal(ensuredClaude.agent.avatarPokemonId, null);
      assert.equal(ensuredClaude.agent.launchCwd, ensuredClaude.agent.workspaceDir);
      assert.equal(fs.existsSync(path.join(root, 'tasks', '_friday')), false);
      assert.ok(trustedDirs.includes(ensuredClaude.agent.workspaceDir));

      // 1b. GET /api/agents/available-providers shares the exact same probe truth source (not swallowed by /:agentId).
      const app = express();
      app.use(express.json());
      app.use('/api/agents', createAgentsRouter(claudeOnlyService));
      const server = await startHttpServer(app);
      try {
        const res = await fetch(`${server.baseUrl}/api/agents/available-providers`);
        assert.equal(res.status, 200);
        const payload = (await res.json()) as {
          nodeId: string;
          defaultProvider: string;
          providers: Array<{ id: string; label: string; installed: boolean; supported: boolean }>;
        };
        assert.equal(payload.nodeId, 'node-self');
        assert.equal(payload.defaultProvider, 'claude');
        assert.deepEqual(payload.providers, [
          { id: 'agy', label: 'AGY', installed: false, supported: true },
          { id: 'claude', label: 'Claude Code', installed: true, supported: true },
          { id: 'codex', label: 'Codex', installed: false, supported: true },
          { id: 'opencode', label: 'OpenCode', installed: false, supported: true },
          { id: 'pi', label: 'Pi', installed: false, supported: true },
          { id: 'gemini', label: 'Gemini CLI', installed: false, supported: true },
        ]);
      } finally {
        await server.close();
      }

      // 2. Priority checks via injectable `isCommandAvailable`: codex-only -> 'codex', none -> 'agy', agy+claude -> 'agy'.
      const checkPriority = async (available: string[], expected: string) => {
        const subRoot = path.join(root, `prio-${expected}-${available.join('-') || 'none'}`);
        const repos = createMemoryRepos();
        try {
          const svc = createAgentsService({
            workbenchRoot: subRoot,
            agentsRepository: repos.agentsRepository,
            tasksRepository: repos.tasksRepository,
            broadcast: () => undefined,
            listAllPtySnapshots: () => [],
            isCommandAvailable: (cmds) => cmds.some((cmd) => available.includes(cmd)),
          });
          assert.equal((await svc.listAvailableProviders()).defaultProvider, expected);
          const res = await svc.ensureLocalCoordinatorAgent();
          assert.equal(res.agent.provider, expected);
        } finally {
          repos.db.close();
        }
      };

      await checkPriority(['codex'], 'codex');
      await checkPriority([], 'agy');
      await checkPriority(['antigravity-cli', 'claude'], 'agy');
    } finally {
      if (previousPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = previousPath;
      }
      if (previousWinPath === undefined) {
        delete process.env.Path;
      } else {
        process.env.Path = previousWinPath;
      }
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('separates active vs archived project memberships on getAgent and never mutates project memberships during startup bootstrap', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agents-backfill-symmetry-'));
    const { db, agentsRepository, tasksRepository } = createMemoryRepos();
    try {
      tasksRepository.createTask({
        id: '_friday',
        title: '星期五',
        taskDir: path.join(root, 'tasks', '_friday'),
      });
      tasksRepository.createTask({
        id: 'proj-active-sym',
        title: '进行中项目',
        status: 'in_progress',
        taskDir: path.join(root, 'tasks', 'proj-active-sym'),
      });
      tasksRepository.createTask({
        id: 'proj-done-sym',
        title: '已完成项目',
        status: 'done',
        taskDir: path.join(root, 'tasks', 'proj-done-sym'),
      });
      tasksRepository.createTask({
        id: 'vps-proxy-setup',
        title: '历史已归档未解绑项目',
        status: 'archived',
        taskDir: path.join(root, 'tasks', 'vps-proxy-setup'),
      });

      const service = createAgentsService({
        workbenchRoot: root,
        agentsRepository,
        tasksRepository,
        nodeName: 'Mac-Hub',
        broadcast: () => undefined,
        listAllPtySnapshots: () => [],
      });

      await service.createAgent({
        id: 'friday-high',
        name: '星期五 · high',
        isCoordinator: true,
        provider: 'agy',
        sessionId: 'fri-high-sym',
        avatarPokemonId: 493,
      });

      // Bind to both an active project and a historical archived project.
      agentsRepository.bindProjectMember({
        projectId: 'proj-active-sym',
        agentId: 'friday-high',
        memberRole: 'pm',
      });
      agentsRepository.bindProjectMember({
        projectId: 'vps-proxy-setup',
        agentId: 'friday-high',
        memberRole: 'pm',
      });

      // `projects` excludes archived projects while `archivedProjects` includes them.
      const beforeStartup = await service.getAgent('friday-high');
      assert.ok(beforeStartup);
      assert.deepEqual(beforeStartup.projects?.map((p) => p.projectId), ['proj-active-sym']);
      assert.equal(beforeStartup.archivedProjects?.some((p) => p.projectId === 'vps-proxy-setup'), true);

      // Startup bootstrap does NOT attach unsolicited PMs to done/other projects or clone sessions.
      const startupResult = await service.ensureStartupCoordinator();
      assert.deepEqual(startupResult.createdAgentIds, []);
      assert.equal(
        agentsRepository.listProjectMembers({ projectId: 'proj-done-sym', includeUnbound: false }).length,
        0,
        'startup bootstrap must never attach PM to done projects',
      );
    } finally {
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('updateAgent syncs name into workspace AGENTS.md profile header while preserving custom body and non-template files', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agents-md-sync-'));
    const { db, agentsRepository, tasksRepository } = createMemoryRepos();
    try {
      const service = createAgentsService({
        workbenchRoot: root,
        agentsRepository,
        tasksRepository,
        nodeName: 'Mac-Hub',
        broadcast: () => undefined,
        listAllPtySnapshots: () => [],
      });

      const created = await service.createAgent({
        id: 'eng-rename',
        name: '杰尼龟前端',
        isCoordinator: false,
        provider: 'agy',
        avatarPokemonId: 7,
      });

      const agentsMdPath = path.join(created.workspaceDir, 'AGENTS.md');
      const customNote = '\n## 自定义补充守则\n\n- 严禁覆盖这条手写规则\n';
      const initialContent = fs.readFileSync(agentsMdPath, 'utf8');
      assert.ok(initialContent.startsWith('# Agent 档案：杰尼龟前端（`eng-rename`）'));
      assert.doesNotMatch(initialContent, /职能/);
      fs.writeFileSync(agentsMdPath, `${initialContent}${customNote}`, 'utf8');

      await service.updateAgent('eng-rename', {
        name: '固拉多 · 主力',
      });

      const updatedContent = fs.readFileSync(agentsMdPath, 'utf8');
      const lines = updatedContent.split('\n');
      assert.equal(lines[0], '# Agent 档案：固拉多 · 主力（`eng-rename`）');
      assert.doesNotMatch(updatedContent, /职能/);
      assert.ok(updatedContent.includes('严禁覆盖这条手写规则'));

      // Custom hand-written AGENTS.md not starting with `# Agent 档案：` must remain completely untouched.
      const customAgent = await service.createAgent({
        id: 'custom-doc-agent',
        name: '旧名字',
        isCoordinator: false,
        provider: 'agy',
        avatarPokemonId: 25,
      });
      const customAgentsMdPath = path.join(customAgent.workspaceDir, 'AGENTS.md');
      const handWritten = '# My Hand-Written Guide\n\n- **职能分类**：`不可动`\n';
      fs.writeFileSync(customAgentsMdPath, handWritten, 'utf8');

      await service.updateAgent('custom-doc-agent', { name: '新名字' });
      assert.equal(fs.readFileSync(customAgentsMdPath, 'utf8'), handWritten);
    } finally {
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('writes Pokémon persona into AGENTS.md on createAgent, first-pick updateAgent, and evolveAgent without touching custom body or memory.md', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agents-pokemon-persona-'));
    const { db, agentsRepository, tasksRepository } = createMemoryRepos();
    try {
      const service = createAgentsService({
        workbenchRoot: root,
        agentsRepository,
        tasksRepository,
        nodeName: 'Mac-Hub',
        broadcast: () => undefined,
        listAllPtySnapshots: () => [],
        collectSessionTokens: async () => 50_000_000, // 5,000 EXP -> Lv.17 (eligible to evolve Squirtle -> Wartortle)
      });

      // 1. Fresh coordinator created without Pokémon (`avatarPokemonId: null`) has NO persona block yet.
      const coord = await service.createAgent({
        id: 'coord-fresh',
        name: '星期五',
        isCoordinator: true,
        provider: 'agy',
      });
      const coordAgentsMdPath = path.join(coord.workspaceDir, 'AGENTS.md');
      const coordMemoryMdPath = path.join(coord.workspaceDir, 'memory.md');
      const initialCoordMemory = fs.readFileSync(coordMemoryMdPath, 'utf8');
      const initialCoordAgentsMd = fs.readFileSync(coordAgentsMdPath, 'utf8');
      assert.equal(initialCoordAgentsMd.includes('## 宝可梦身份与性格特质'), false);

      // Append user custom section before first avatar pick.
      fs.writeFileSync(coordAgentsMdPath, `${initialCoordAgentsMd}\n## 老板专属守则\n\n- 严禁覆盖这条守则\n`, 'utf8');

      // 2. First-pick Pokémon (`null -> 383` 固拉多) via updateAgent injects persona block and preserves custom section & memory.md.
      await service.updateAgent('coord-fresh', { name: '固拉多', avatarPokemonId: 383 });
      const pickedCoordAgentsMd = fs.readFileSync(coordAgentsMdPath, 'utf8');
      assert.ok(pickedCoordAgentsMd.startsWith('# Agent 档案：固拉多（`coord-fresh`）'));
      assert.ok(pickedCoordAgentsMd.includes('`#0383` 固拉多（大陆宝可梦）'));
      assert.ok(pickedCoordAgentsMd.includes('彩蛋称号「不会飞」'));
      assert.ok(pickedCoordAgentsMd.includes('属性：地面'));
      assert.ok(pickedCoordAgentsMd.includes('特性：日照'));
      assert.ok(pickedCoordAgentsMd.includes('- **官方图鉴**：'));
      assert.ok(pickedCoordAgentsMd.includes('严禁覆盖这条守则'));
      assert.equal(fs.readFileSync(coordMemoryMdPath, 'utf8'), initialCoordMemory);

      // 3. Regular worker created with #7 杰尼龟 gets persona block immediately on creation.
      const squirtle = await service.createAgent({
        id: 'eng-squirtle-persona',
        name: '工程 1 号',
        isCoordinator: false,
        provider: 'agy',
        sessionId: 'sess-squirtle-persona',
        avatarPokemonId: 7,
      });
      const workerAgentsMdPath = path.join(squirtle.workspaceDir, 'AGENTS.md');
      const workerMemoryMdPath = path.join(squirtle.workspaceDir, 'memory.md');
      const initialWorkerMemory = fs.readFileSync(workerMemoryMdPath, 'utf8');
      const initialWorkerAgentsMd = fs.readFileSync(workerAgentsMdPath, 'utf8');
      assert.ok(initialWorkerAgentsMd.includes('`#0007` 杰尼龟（小龟宝可梦）'));
      assert.ok(initialWorkerAgentsMd.includes('特性：激流 / 雨盘'));
      assert.ok(initialWorkerAgentsMd.includes('可进化为 卡咪龟 `#0008`'));

      // Add hand-written footer note to verify evolution keeps it untouched.
      fs.writeFileSync(workerAgentsMdPath, `${initialWorkerAgentsMd}\n## 个人习惯\n\n- 交付前先跑 typecheck\n`, 'utf8');

      // 4. Evolve #7 杰尼龟 -> #8 卡咪龟 updates ONLY the persona block in AGENTS.md and never touches custom body or memory.md.
      const evolved = await service.evolveAgent('eng-squirtle-persona');
      assert.equal(evolved.fromPokemonId, 7);
      assert.equal(evolved.toPokemonId, 8);
      const evolvedAgentsMd = fs.readFileSync(workerAgentsMdPath, 'utf8');
      assert.equal(evolvedAgentsMd.includes('`#0007` 杰尼龟（小龟宝可梦）'), false);
      assert.ok(evolvedAgentsMd.includes('`#0008` 卡咪龟（龟宝可梦）'));
      assert.ok(evolvedAgentsMd.includes('进化自 杰尼龟 `#0007`'));
      assert.ok(evolvedAgentsMd.includes('可进化为 水箭龟 `#0009`'));
      assert.ok(evolvedAgentsMd.includes('交付前先跑 typecheck'));
      assert.equal(fs.readFileSync(workerMemoryMdPath, 'utf8'), initialWorkerMemory);
    } finally {
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('settles EXP via syncAgentExpBySession / syncAgentExpById with level-up & evolution unlock detection and debounced event watcher', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agents-exp-sync-'));
    const { db, agentsRepository, tasksRepository } = createMemoryRepos();
    try {
      let currentSessionTokens = 8_200_000; // 4,100 EXP -> Lv.15 (Squirtle evolves at Lv.16 = 4,608 EXP under 18 * L^2)
      let tokenReads = 0;
      let shouldThrowOnRead = false;

      const service = createAgentsService({
        workbenchRoot: root,
        agentsRepository,
        tasksRepository,
        nodeName: 'Mac-Hub',
        broadcast: () => undefined,
        listAllPtySnapshots: () => [],
        collectSessionTokens: async () => {
          tokenReads += 1;
          if (shouldThrowOnRead) {
            throw new Error('simulated transcript read failure');
          }
          return currentSessionTokens;
        },
      });

      const squirtle = await service.createAgent({
        id: 'eng-exp-squirtle',
        name: '杰尼龟',
        isCoordinator: false,
        provider: 'agy',
        sessionId: 'sess-squirtle-exp',
        avatarPokemonId: 7,
      });

      // Seed initial Lv.15 baseline (`8,200,000` non-cached tokens -> 4,100 EXP -> Lv.15, no evolutions yet)
      const baseline = await service.syncAgentExpBySession('sess-squirtle-exp');
      assert.ok(baseline);
      assert.equal(baseline.agent.id, squirtle.id);
      assert.equal(baseline.expChanged, true);
      assert.equal(baseline.leveledUp, true);
      assert.equal(baseline.evolutionUnlocked, false);
      assert.equal(baseline.agent.level, 15);
      assert.deepEqual(baseline.agent.availableEvolutions, []);

      // Repeat with unchanged tokens -> no change, no level-up, no evolution unlock
      const noOp = await service.syncAgentExpById(squirtle.id);
      assert.ok(noOp);
      assert.equal(noOp.expChanged, false);
      assert.equal(noOp.leveledUp, false);
      assert.equal(noOp.evolutionUnlocked, false);

      // Cross Lv.16 threshold (`9,220,000` tokens -> 4,610 EXP -> Lv.16 -> unlocks Wartortle #8!)
      currentSessionTokens = 9_220_000;
      const unlocked = await service.syncAgentExpBySession('SESS-SQUIRTLE-EXP');
      assert.ok(unlocked);
      assert.equal(unlocked.expChanged, true);
      assert.equal(unlocked.leveledUp, true);
      assert.equal(unlocked.evolutionUnlocked, true);
      assert.equal(unlocked.agent.level, 16);
      assert.equal(unlocked.agent.availableEvolutions?.length, 1);
      assert.equal(unlocked.agent.availableEvolutions?.[0]?.to, 8);

      // Subsequent EXP gain within Lv.16: expChanged=true, leveledUp=false, evolutionUnlocked=false
      currentSessionTokens = 9_500_000;
      const midLevel = await service.syncAgentExpBySession('sess-squirtle-exp');
      assert.ok(midLevel);
      assert.equal(midLevel.expChanged, true);
      assert.equal(midLevel.leveledUp, false);
      assert.equal(midLevel.evolutionUnlocked, false);
      assert.equal(midLevel.agent.level, 16);

      // Unknown session & collector exceptions never throw
      assert.equal(await service.syncAgentExpBySession('missing-session'), null);
      assert.equal(await service.syncAgentExpById('missing-agent'), null);
      shouldThrowOnRead = true;
      const safeErr = await service.syncAgentExpBySession('sess-squirtle-exp');
      assert.ok(safeErr);
      assert.equal(safeErr.expChanged, false);
      shouldThrowOnRead = false;

      // Event watcher: PTY `turn_idle` + local group message triggers with per-session debounce
      const listeners: {
        pty: ((event: ManagedPtyLifecycleEvent) => void) | null;
        msg:
          | ((
              msg: { nodeId: string; senderType: string; sessionId?: string | null; agentId?: string | null },
              meta: { origin: 'local' | 'remote' },
            ) => void)
          | null;
      } = { pty: null, msg: null };
      const emitted: AgentProgressionUpdatedPayload[] = [];
      let clockMs = 10_000;

      const watcher = createAgentExpEventWatcher({
        syncAgentExpBySession: service.syncAgentExpBySession,
        syncAgentExpById: service.syncAgentExpById,
        publishProgression: (payload) => emitted.push(payload),
        subscribePtyLifecycle: (listener) => {
          listeners.pty = listener;
          return () => {
            listeners.pty = null;
          };
        },
        onGroupMessageCreated: (listener) => {
          listeners.msg = listener;
          return () => {
            listeners.msg = null;
          };
        },
        debounceMs: 60,
        now: () => clockMs,
      });

      watcher.start();
      try {
        const readsBefore = tokenReads;
        // Plain-shell exit & remote/user messages are ignored
        listeners.pty?.({
          type: 'exit',
          ptyKey: 'plain-1',
          taskId: null,
          provider: 'plain-shell',
          sessionId: 'sess-squirtle-exp',
          cwd: root,
          lastDispatchedAt: null,
          recentOutput: '',
        });
        listeners.msg?.(
          { nodeId: 'node-win', senderType: 'member', sessionId: 'sess-squirtle-exp', agentId: squirtle.id },
          { origin: 'remote' },
        );
        listeners.msg?.(
          { nodeId: 'local', senderType: 'user', sessionId: 'sess-squirtle-exp', agentId: null },
          { origin: 'local' },
        );
        await new Promise((resolve) => setTimeout(resolve, 15));
        assert.equal(tokenReads, readsBefore);
        assert.equal(emitted.length, 0);

        // Local PTY `turn_idle` triggers immediate scan & emits `agent.progression_updated`
        currentSessionTokens = 10_500_000; // 5,250 EXP -> Lv.17 (18 * 17^2 = 5,202 EXP)
        listeners.pty?.({
          type: 'turn_idle',
          ptyKey: 'pty-agy-1',
          taskId: 'task-management',
          provider: 'agy',
          sessionId: 'sess-squirtle-exp',
          cwd: root,
          lastDispatchedAt: clockMs,
          recentOutput: '',
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(tokenReads, readsBefore + 1);
        assert.equal(emitted.length, 1);
        assert.equal(emitted[0]?.type, 'agent.progression_updated');
        assert.equal(emitted[0]?.nodeId, 'node-self');
        assert.equal(emitted[0]?.agentId, squirtle.id);
        assert.equal(emitted[0]?.level, 17);
        assert.equal(emitted[0]?.leveledUp, true);

        // Rapid local chat message within 60ms cooldown does NOT immediately rescan;
        // it coalesces into a single trailing scan after cooldown elapses.
        clockMs += 10;
        currentSessionTokens = 11_800_000; // Lv.18
        listeners.msg?.(
          { nodeId: 'local', senderType: 'member', sessionId: 'sess-squirtle-exp', agentId: squirtle.id },
          { origin: 'local' },
        );
        assert.equal(tokenReads, readsBefore + 1, 'must debounce second scan within cooldown window');
        clockMs += 70;
        await new Promise((resolve) => setTimeout(resolve, 90));
        assert.equal(tokenReads, readsBefore + 2);
        assert.equal(emitted.length, 2);
        assert.equal(emitted[1]?.level, 18);
      } finally {
        watcher.stop();
      }
    } finally {
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('merges borrowed project memberships bidirectionally in listAgents(scope=all) across node.id and peerId', async () => {
    const macRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agents-bidi-mac-'));
    const macRepos = createMemoryRepos('peer-mac-bidi');

    try {
      // Mac owns project `proj-mac-1` and borrows Win's `win-dev` using Win's peerId (`peer-win-bidi`).
      macRepos.tasksRepository.createTask({
        id: 'proj-mac-1',
        nodeId: 'peer-mac-bidi',
        title: 'Mac 主项目',
        taskDir: path.join(macRoot, 'tasks', 'proj-mac-1'),
      });
      // Replicate Win's `win-dev` agent, `proj-win-1` project, and Win's borrowed membership of Mac's `mac-pm` locally via sync_ops!
      macRepos.syncService.applySyncOps(
        [
          {
            originPeerId: 'peer-win-bidi',
            originEpoch: 'ep-win-bidi',
            originSeq: 1,
            hlc: '0000000000001_0000_peer-win-bidi',
            domain: 'agent',
            entityKey: 'peer-win-bidi:win-dev',
            opType: 'upsert',
            payload: {
              ownerPeerId: 'peer-win-bidi',
              agentId: 'win-dev',
              name: 'Win 研发',
              isCoordinator: false,
              avatarPokemonId: 25,
              level: 1,
              exp: 0,
              totalTokens: 0,
              everstone: false,
              status: 'active',
              boundSessionId: null,
              provider: 'codex',
              rev: 1,
              deletedAt: null,
            },
          },
          {
            originPeerId: 'peer-win-bidi',
            originEpoch: 'ep-win-bidi',
            originSeq: 2,
            hlc: '0000000000002_0000_peer-win-bidi',
            domain: 'task',
            entityKey: 'peer-win-bidi:proj-win-1',
            opType: 'upsert',
            payload: {
              ownerPeerId: 'peer-win-bidi',
              taskId: 'proj-win-1',
              title: 'Win 视觉项目',
              description: '',
              status: 'in_progress',
              priority: 'medium',
              repos: [],
              avatar: null,
              avatarPokemonId: null,
              projectChannelId: null,
              rev: 1,
              deletedAt: null,
            },
          },
          {
            originPeerId: 'peer-win-bidi',
            originEpoch: 'ep-win-bidi',
            originSeq: 3,
            hlc: '0000000000003_0000_peer-win-bidi',
            domain: 'task_member',
            entityKey: 'peer-win-bidi:proj-win-1:peer-mac-bidi:mac-pm',
            opType: 'upsert',
            payload: {
              projectOwnerPeerId: 'peer-win-bidi',
              projectId: 'proj-win-1',
              agentOwnerPeerId: 'peer-mac-bidi',
              agentId: 'mac-pm',
              memberRole: 'pm',
              joinedAt: '2026-12-08T00:00:00.000Z',
              unboundAt: null,
              rev: 1,
              deletedAt: null,
            },
          },
        ],
        { isReplay: true },
      );

      const macService = createAgentsService({
        workbenchRoot: macRoot,
        agentsRepository: macRepos.agentsRepository,
        tasksRepository: macRepos.tasksRepository,
        syncService: macRepos.syncService,
        nodeId: 'peer-mac-bidi',
        nodeName: 'Mac-Node',
        broadcast: () => undefined,
        listAllPtySnapshots: () => [],
        nodesService: {
          getSelfId: () => 'peer-mac-bidi',
          isPeerOnline: (pid) => pid === 'peer-win-bidi',
          listStoredRemoteNodes: () => [
            {
              id: 'peer-win-bidi',
              peerId: 'peer-win-bidi',
              name: 'Win工作机',
              url: 'http://127.0.0.1:9001',
              token: 'win-tok',
              insecureTls: false,
              createdAt: '2026-12-08T00:00:00.000Z',
              updatedAt: '2026-12-08T00:00:00.000Z',
            },
          ],
        },
      });
      await macService.createAgent({
        id: 'mac-pm',
        name: 'Mac PM',
        isCoordinator: false,
        provider: 'agy',
      });
      macRepos.agentsRepository.bindProjectMember({
        projectNodeId: 'peer-mac-bidi',
        projectId: 'proj-mac-1',
        agentId: 'win-dev',
        agentNodeId: 'peer-win-bidi',
        memberRole: 'member',
      });

      const payload = await macService.listAgents({ scope: 'all' });
      const macPm = payload.agents.find((a) => a.nodeId === 'peer-mac-bidi' && a.id === 'mac-pm');
      const winDev = payload.agents.find((a) => a.nodeId === 'peer-win-bidi' && a.id === 'win-dev');

      // Reverse direction: Win's borrowed membership on `proj-win-1` merges onto Mac's local `mac-pm`!
      assert.ok(macPm);
      assert.ok(
        (macPm.projects ?? []).some((p) => p.projectId === 'proj-win-1' && p.projectNodeId === 'peer-win-bidi'),
        `expected mac-pm to include Win borrowed project, got ${JSON.stringify(macPm.projects)}`,
      );

      // Forward direction: Mac's borrowed membership keyed by Win's `peerId` merges onto `win-dev`!
      assert.ok(winDev);
      assert.ok(
        (winDev.projects ?? []).some((p) => p.projectId === 'proj-mac-1' && p.projectNodeId === 'peer-mac-bidi'),
        `expected win-dev to include Mac borrowed project via peerId match, got ${JSON.stringify(winDev.projects)}`,
      );
    } finally {
      macRepos.db.close();
      fs.rmSync(macRoot, { recursive: true, force: true });
    }
  });

  it('idempotently migrates legacy coordinator launchCwd from tasks/_friday to agents/<id> including .claude configs and Claude transcripts', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-coord-migrate-'));
    const claudeConfigDir = path.join(root, 'claude-home');
    const legacyDir = path.join(root, 'tasks', '_friday');
    const workspaceDir = path.join(root, 'agents', 'friday-legacy');
    const symlinkLegacyWorkspace = path.join(root, 'agents', 'friday-symlink-case');
    const { db, agentsRepository, tasksRepository } = createMemoryRepos();

    const encodeClaudePath = (cwd: string) => path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-');

    try {
      // Seed legacy `tasks/_friday` with `.claude/skills`, `.claude/settings.json`, non-symlink `CLAUDE.md`, and a circular symlink.
      fs.mkdirSync(path.join(legacyDir, '.claude', 'skills', 'ops-check'), { recursive: true });
      fs.writeFileSync(
        path.join(legacyDir, '.claude', 'skills', 'ops-check', 'SKILL.md'),
        '# Ops Check Skill\n',
        'utf8',
      );
      fs.writeFileSync(
        path.join(legacyDir, '.claude', 'settings.json'),
        '{"legacy": true}\n',
        'utf8',
      );
      fs.writeFileSync(path.join(legacyDir, 'CLAUDE.md'), '# Legacy Coordinator Instructions\n', 'utf8');

      // Seed existing `workspaceDir` with a newer `.claude/settings.json` that MUST NOT be overwritten.
      fs.mkdirSync(path.join(workspaceDir, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(workspaceDir, 'AGENTS.md'), '# Existing Coordinator\n', 'utf8');
      fs.writeFileSync(path.join(workspaceDir, 'memory.md'), '# Existing Memory\n', 'utf8');
      fs.writeFileSync(
        path.join(workspaceDir, '.claude', 'settings.json'),
        '{"newer": true}\n',
        'utf8',
      );

      // Add a circular symlink inside legacy `.claude/` pointing back to `workspaceDir` (must be skipped safely).
      if (process.platform !== 'win32') {
        fs.symlinkSync(workspaceDir, path.join(legacyDir, '.claude', 'loop-back'));
      }

      // Seed Claude transcripts under `<claudeConfigDir>/projects/<encoded-legacyDir>/` + pre-existing target `.jsonl`.
      const oldClaudeProjectDir = path.join(claudeConfigDir, 'projects', encodeClaudePath(legacyDir));
      const newClaudeProjectDir = path.join(claudeConfigDir, 'projects', encodeClaudePath(workspaceDir));
      fs.mkdirSync(path.join(oldClaudeProjectDir, 'sess-1111', 'subagents'), { recursive: true });
      fs.writeFileSync(path.join(oldClaudeProjectDir, 'sess-1111.jsonl'), '{"type":"user","message":{"role":"user","content":"old-main"}}\n', 'utf8');
      fs.writeFileSync(
        path.join(oldClaudeProjectDir, 'sess-1111', 'subagents', 'agent-sub.jsonl'),
        '{"msg":"old-sub"}\n',
        'utf8',
      );
      fs.writeFileSync(path.join(oldClaudeProjectDir, 'sess-conflict.jsonl'), '{"msg":"old-stale"}\n', 'utf8');

      fs.mkdirSync(newClaudeProjectDir, { recursive: true });
      fs.writeFileSync(path.join(newClaudeProjectDir, 'sess-conflict.jsonl'), '{"msg":"new-keep"}\n', 'utf8');

      agentsRepository.createAgent({
        id: 'friday-legacy',
        name: '小新总控',
        isCoordinator: true,
        provider: 'claude',
        sessionId: 'sess-1111',
        avatarPokemonId: 487,
        workspaceDir,
        status: 'active',
      });

      const trustedDirs: string[] = [];
      const service = createAgentsService({
        workbenchRoot: root,
        agentsRepository,
        tasksRepository,
        claudeConfigDir,
        broadcast: () => undefined,
        listAllPtySnapshots: () => [],
        ensureClaudeProjectTrusted: (cwd) => {
          trustedDirs.push(cwd);
          return true;
        },
      });

      db.prepare('UPDATE workbench_agents SET launch_cwd = ? WHERE id = ?').run(legacyDir, 'friday-legacy');
      // 1. First startup migrates configs, Claude transcripts, trust cache, and DB launch_cwd.
      const first = await service.ensureStartupCoordinator();
      assert.deepEqual(first.createdAgentIds, []);
      assert.deepEqual(first.migratedCoordinatorAgentIds, ['friday-legacy']);

      const migratedAgent = agentsRepository.getAgent('friday-legacy');
      assert.ok(migratedAgent);
      assert.equal(migratedAgent.launchCwd, workspaceDir);
      assert.deepEqual(trustedDirs, [workspaceDir]);

      // `.claude/skills` and non-symlink `CLAUDE.md` copied; newer `settings.json` preserved; circular symlink skipped.
      assert.equal(
        fs.readFileSync(path.join(workspaceDir, '.claude', 'skills', 'ops-check', 'SKILL.md'), 'utf8'),
        '# Ops Check Skill\n',
      );
      assert.equal(
        fs.readFileSync(path.join(workspaceDir, '.claude', 'settings.json'), 'utf8'),
        '{"newer": true}\n',
      );
      assert.equal(
        fs.readFileSync(path.join(workspaceDir, 'CLAUDE.md'), 'utf8'),
        '# Legacy Coordinator Instructions\n',
      );
      assert.equal(fs.existsSync(path.join(workspaceDir, '.claude', 'loop-back')), false);

      // Claude transcripts migrated without overwriting newer target `.jsonl`.
      assert.equal(
        fs.readFileSync(path.join(newClaudeProjectDir, 'sess-1111.jsonl'), 'utf8'),
        '{"type":"user","message":{"role":"user","content":"old-main"}}\n',
      );
      assert.equal(
        fs.readFileSync(path.join(newClaudeProjectDir, 'sess-1111', 'subagents', 'agent-sub.jsonl'), 'utf8'),
        '{"msg":"old-sub"}\n',
      );
      assert.equal(
        fs.readFileSync(path.join(newClaudeProjectDir, 'sess-conflict.jsonl'), 'utf8'),
        '{"msg":"new-keep"}\n',
      );

      // 2. Second startup is strict zero-op (idempotent): does not re-trust or re-copy deleted files.
      trustedDirs.length = 0;
      fs.unlinkSync(path.join(workspaceDir, 'CLAUDE.md'));
      const second = await service.ensureStartupCoordinator();
      assert.deepEqual(second.migratedCoordinatorAgentIds, []);
      assert.deepEqual(trustedDirs, []);
      assert.equal(fs.existsSync(path.join(workspaceDir, 'CLAUDE.md')), false);

      // 3. Symlink `CLAUDE.md` in legacy `tasks/_friday` must NOT be copied during migration.
      if (process.platform !== 'win32') {
        fs.unlinkSync(path.join(legacyDir, 'CLAUDE.md'));
        fs.symlinkSync(path.join(workspaceDir, 'AGENTS.md'), path.join(legacyDir, 'CLAUDE.md'));
        fs.mkdirSync(symlinkLegacyWorkspace, { recursive: true });
        agentsRepository.createAgent({
          id: 'friday-symlink-case',
          name: '软链总控',
          isCoordinator: true,
          provider: 'agy',
          sessionId: null,
          avatarPokemonId: null,
          workspaceDir: symlinkLegacyWorkspace,
          status: 'active',
        });
        db.prepare('UPDATE workbench_agents SET launch_cwd = ? WHERE id = ?').run(legacyDir, 'friday-symlink-case');
        const third = await service.ensureStartupCoordinator();
        assert.deepEqual(third.migratedCoordinatorAgentIds, ['friday-symlink-case']);
        assert.equal(agentsRepository.getAgent('friday-symlink-case')?.launchCwd, symlinkLegacyWorkspace);
        assert.equal(fs.existsSync(path.join(symlinkLegacyWorkspace, 'CLAUDE.md')), false);
      }
    } finally {
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('migrates bound coordinator sessions.project_path from tasks/_friday to workspaceDir even when launch_cwd is already migrated, enforcing FK & idempotency', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-coord-session-migrate-'));
    const claudeConfigDir = path.join(root, 'claude-home');
    const legacyDir = path.join(root, 'tasks', '_friday');
    const claudeWorkspaceDir = path.join(root, 'agents', 'friday-claude-v290');
    const agyWorkspaceDir = path.join(root, 'agents', 'friday-agy-v290');
    const previousAgyDir = process.env.ANTIGRAVITY_CLI_DIR;
    process.env.ANTIGRAVITY_CLI_DIR = root;
    const unrelatedDir = path.join(root, 'tasks', 'other-project');
    const { db, agentsRepository, tasksRepository } = createMemoryRepos();

    const encodeClaudePath = (cwd: string) => path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-');

    try {
      const logs = path.join(root, 'brain', 'sess-agy-provider', '.system_generated', 'logs');
      fs.mkdirSync(logs, { recursive: true });
      fs.writeFileSync(path.join(logs, 'transcript.jsonl'), JSON.stringify({ type: 'USER_INPUT', content: 'old' }));
      // Create `projects` and `sessions` tables with the real production FOREIGN KEY constraint.
      db.exec(`
        CREATE TABLE IF NOT EXISTS projects (
          project_id TEXT PRIMARY KEY NOT NULL,
          project_path TEXT NOT NULL UNIQUE,
          custom_project_name TEXT DEFAULT NULL,
          isStarred BOOLEAN DEFAULT 0,
          isArchived BOOLEAN DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS sessions (
          session_id TEXT NOT NULL PRIMARY KEY,
          provider TEXT NOT NULL DEFAULT 'claude',
          provider_session_id TEXT,
          custom_name TEXT,
          project_path TEXT,
          jsonl_path TEXT,
          isArchived BOOLEAN DEFAULT 0,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (project_path) REFERENCES projects(project_path)
          ON DELETE SET NULL
          ON UPDATE CASCADE
        );
      `);

      fs.mkdirSync(legacyDir, { recursive: true });
      fs.mkdirSync(claudeWorkspaceDir, { recursive: true });
      fs.mkdirSync(agyWorkspaceDir, { recursive: true });
      fs.mkdirSync(unrelatedDir, { recursive: true });

      // Seed projects: legacyDir + unrelatedDir exist; claudeWorkspaceDir does NOT exist yet; agyWorkspaceDir exists as archived.
      db.prepare(
        `INSERT INTO projects (project_id, project_path, custom_project_name, isArchived)
         VALUES ('proj-legacy', ?, '_friday', 0),
                ('proj-other', ?, 'other-project', 0),
                ('proj-agy-arch', ?, 'friday-agy-v290', 1)`,
      ).run(legacyDir, unrelatedDir, agyWorkspaceDir);

      // Seed Claude transcript under legacy encoded dir and pre-existing newer file in destination dir.
      const oldClaudeDir = path.join(claudeConfigDir, 'projects', encodeClaudePath(legacyDir));
      const newClaudeDir = path.join(claudeConfigDir, 'projects', encodeClaudePath(claudeWorkspaceDir));
      fs.mkdirSync(oldClaudeDir, { recursive: true });
      const oldJsonlPath = path.join(oldClaudeDir, 'sess-claude-bound.jsonl');
      fs.writeFileSync(oldJsonlPath, '{"type":"user","message":{"role":"user","content":"claude-history"}}\n', 'utf8');
      fs.writeFileSync(path.join(oldClaudeDir, 'sess-keep-new.jsonl'), '{"msg":"old-stale"}\n', 'utf8');
      fs.mkdirSync(newClaudeDir, { recursive: true });
      fs.writeFileSync(path.join(newClaudeDir, 'sess-keep-new.jsonl'), '{"msg":"new-fresh"}\n', 'utf8');

      // Seed sessions:
      // 1) Claude bound session still pointing at legacyDir (even though agent.launch_cwd is ALREADY claudeWorkspaceDir!)
      // 2) AGY bound session matched via provider_session_id still pointing at legacyDir
      // 3) Unrelated session pointing at unrelatedDir (must remain untouched)
      db.prepare(
        `INSERT INTO sessions (session_id, provider, provider_session_id, custom_name, project_path, jsonl_path)
         VALUES ('sess-claude-bound', 'claude', 'sess-claude-bound', '小新总控', ?, ?),
                ('app-agy-uuid', 'agy', 'sess-agy-provider', '阿尔宙斯', ?, NULL),
                ('sess-unrelated', 'claude', 'sess-unrelated', '其他会话', ?, NULL)`,
      ).run(legacyDir, oldJsonlPath, legacyDir, unrelatedDir);

      agentsRepository.createAgent({
        id: 'friday-claude-v290',
        name: '小新总控',
        isCoordinator: true,
        provider: 'claude',
        sessionId: 'sess-claude-bound',
        avatarPokemonId: 487,
        workspaceDir: claudeWorkspaceDir,
        launchCwd: claudeWorkspaceDir,
        status: 'active',
      });
      agentsRepository.createAgent({
        id: 'friday-agy-v290',
        name: '阿尔宙斯',
        isCoordinator: true,
        provider: 'agy',
        sessionId: 'sess-agy-provider',
        avatarPokemonId: 493,
        workspaceDir: agyWorkspaceDir,
        launchCwd: agyWorkspaceDir,
        status: 'active',
      });
      agentsRepository.createAgent({
        id: 'friday-other-cwd',
        name: '其他总控',
        isCoordinator: true,
        provider: 'claude',
        sessionId: null,
        avatarPokemonId: 483,
        workspaceDir: path.join(root, 'agents', 'friday-other-cwd'),
        launchCwd: path.join(root, 'agents', 'friday-other-cwd'),
        status: 'active',
      });

      const trustedDirs: string[] = [];
      const service = createAgentsService({
        workbenchRoot: root,
        agentsRepository,
        tasksRepository,
        claudeConfigDir,
        broadcast: () => undefined,
        listAllPtySnapshots: () => [],
        ensureClaudeProjectTrusted: (cwd) => {
          trustedDirs.push(cwd);
          return true;
        },
      });

      // 1. First startup migrates both bound sessions' project_path (creating/reactivating FK projects rows),
      //    copies Claude history no-clobber, pre-trusts Claude workspaceDir, and leaves unrelated session untouched.
      const first = await service.ensureStartupCoordinator();
      assert.deepEqual(first.createdAgentIds, []);
      assert.deepEqual(
        [...(first.migratedCoordinatorAgentIds ?? [])].sort(),
        ['friday-agy-v290', 'friday-claude-v290'],
      );
      assert.deepEqual(trustedDirs, [claudeWorkspaceDir]);

      const claudeSessionRow = db
        .prepare('SELECT project_path, jsonl_path FROM sessions WHERE session_id = ?')
        .get('sess-claude-bound') as { project_path: string; jsonl_path: string | null };
      assert.equal(claudeSessionRow.project_path, claudeWorkspaceDir);
      assert.equal(claudeSessionRow.jsonl_path, path.join(newClaudeDir, 'sess-claude-bound.jsonl'));
      assert.equal(
        fs.readFileSync(path.join(newClaudeDir, 'sess-claude-bound.jsonl'), 'utf8'),
        '{"type":"user","message":{"role":"user","content":"claude-history"}}\n',
      );
      assert.equal(
        fs.readFileSync(path.join(newClaudeDir, 'sess-keep-new.jsonl'), 'utf8'),
        '{"msg":"new-fresh"}\n',
      );

      const agySessionRow = db
        .prepare('SELECT project_path FROM sessions WHERE session_id = ?')
        .get('app-agy-uuid') as { project_path: string };
      assert.equal(agySessionRow.project_path, agyWorkspaceDir);

      // Archived project row for agyWorkspaceDir was reactivated to satisfy active FK cleanly.
      const agyProjectRow = db
        .prepare('SELECT isArchived FROM projects WHERE project_path = ?')
        .get(agyWorkspaceDir) as { isArchived: number };
      assert.equal(agyProjectRow.isArchived, 0);

      // Unrelated session stays untouched.
      const unrelatedSessionRow = db
        .prepare('SELECT project_path FROM sessions WHERE session_id = ?')
        .get('sess-unrelated') as { project_path: string };
      assert.equal(unrelatedSessionRow.project_path, unrelatedDir);

      // 2. Second startup is strictly idempotent (zero-op: no migration, no re-trust).
      trustedDirs.length = 0;
      const second = await service.ensureStartupCoordinator();
      assert.deepEqual(second.migratedCoordinatorAgentIds, []);
      assert.deepEqual(trustedDirs, []);
    } finally {
      if (previousAgyDir === undefined) delete process.env.ANTIGRAVITY_CLI_DIR;
      else process.env.ANTIGRAVITY_CLI_DIR = previousAgyDir;
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('asynchronously triggers onAgentCreated and bootstraps initial CLI session with persona prompt, session persistence, and missing-CLI fallback', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agent-bootstrap-'));
    const { db, agentsRepository, tasksRepository } = createMemoryRepos();
    const broadcasts: Array<Record<string, unknown>> = [];
    const createdEvents: Array<{ agent: AgentRecord; meta: OnAgentCreatedMeta }> = [];
    let hookImpl: ((agent: AgentRecord, meta: OnAgentCreatedMeta) => void | Promise<void>) | null = (agent, meta) => {
      createdEvents.push({ agent, meta });
    };

    try {
      tasksRepository.createTask({
        id: 'proj-onboard',
        title: '入职测试项目',
        status: 'in_progress',
        taskDir: path.join(root, 'tasks', 'proj-onboard'),
      });

      const service = createAgentsService({
        workbenchRoot: root,
        agentsRepository,
        tasksRepository,
        broadcast: (payload) => broadcasts.push(payload),
        listAllPtySnapshots: () => [],
        getOnAgentCreated: () => hookImpl,
      });

      // 1. Built-in startup coordinator bootstrap MUST NOT trigger `onAgentCreated`.
      await service.ensureLocalCoordinatorAgent();
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(createdEvents.length, 0);

      // 2. Agent created WITH existing sessionId or `skipSessionBootstrap: true` MUST NOT trigger `onAgentCreated`.
      await service.createAgent({
        id: 'agent-with-sess',
        name: '已有会话员工',
        provider: 'codex',
        sessionId: 'existing-sess-1',
      });
      await service.createAgent({
        id: 'agent-skip-flag',
        name: '跳过引导员工',
        provider: 'codex',
        skipSessionBootstrap: true,
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(createdEvents.length, 0);

      // 3. New sessionless agent triggers `onAgentCreated` asynchronously (non-blocking).
      let hookStartedBeforeReturn = false;
      hookImpl = (agent, meta) => {
        hookStartedBeforeReturn = true;
        createdEvents.push({ agent, meta });
      };
      const newAgent = await service.createAgent({
        id: 'agent-new-codex',
        name: '新入职工程师',
        isCoordinator: false,
        provider: 'codex',
        initialProjects: ['proj-onboard'],
      });
      assert.equal(hookStartedBeforeReturn, false);
      assert.equal(newAgent.sessionId, null);

      await new Promise((resolve) => setTimeout(resolve, 15));
      assert.equal(createdEvents.length, 1);
      assert.equal(createdEvents[0].agent.id, 'agent-new-codex');
      assert.deepEqual(createdEvents[0].meta.boundProjectIds, ['proj-onboard']);

      // 4. `bootstrapNewAgentSession` dispatches with bypassPermissions=true, workspace cwd, silent persona prompt,
      //    and persists newly bound sessionId via onSessionBound + broadcasts `agents_updated`.
      const dispatchedInputs: DispatchManagedPtyInput[] = [];
      const persistedCallbacks: Array<{ sessionId: string; taskId: string }> = [];
      broadcasts.length = 0;

      const codexResult = bootstrapNewAgentSession({
        agent: newAgent,
        boundProjectIds: ['proj-onboard'],
        agentsRepository,
        broadcast: (payload) => broadcasts.push(payload),
        isProviderInstalled: (p) => p === 'codex',
        dispatchPty: (input) => {
          dispatchedInputs.push(input);
          // Simulate async native session binding (AGY/Codex)
          input.onSessionBound?.('codex-thread-999');
          input.onSessionBound?.('codex-thread-999'); // duplicate callback must be deduplicated
          return {
            status: 'created',
            ptyKey: 'pty-codex-999',
            sessionId: null,
            provider: 'codex',
            cwd: input.cwd,
          };
        },
        onSessionPersisted: ({ sessionId, taskId }) => {
          persistedCallbacks.push({ sessionId, taskId });
        },
      });
      assert.equal(codexResult.status, 'dispatched');
      assert.equal(dispatchedInputs.length, 1);
      assert.equal(dispatchedInputs[0].taskId, 'proj-onboard');
      assert.equal(dispatchedInputs[0].provider, 'codex');
      assert.equal(dispatchedInputs[0].bypassPermissions, true);
      assert.equal(dispatchedInputs[0].cwd, newAgent.launchCwd);
      assert.ok(dispatchedInputs[0].prompt.includes('AGENTS.md'));
      assert.ok(dispatchedInputs[0].prompt.includes('memory.md'));
      assert.ok(dispatchedInputs[0].prompt.includes('严禁往任何群聊'));

      assert.equal(agentsRepository.getAgent('agent-new-codex')?.sessionId, 'codex-thread-999');
      assert.deepEqual(persistedCallbacks, [{ sessionId: 'codex-thread-999', taskId: 'proj-onboard' }]);
      assert.ok(broadcasts.some((b) => b.type === 'agents_updated' && b.agentId === 'agent-new-codex'));

      // 5. Synchronous `result.sessionId` (Claude) persists immediately even if onSessionBound wasn't called yet;
      //    standalone agent without projects aligns `taskId = agent.id`.
      const claudeAgent = await service.createAgent({
        id: 'agent-new-claude',
        name: '新 Claude 研发',
        isCoordinator: false,
        provider: 'claude',
        skipSessionBootstrap: true,
      });
      const claudeResult = bootstrapNewAgentSession({
        agent: claudeAgent,
        boundProjectIds: [],
        agentsRepository,
        broadcast: (payload) => broadcasts.push(payload),
        isProviderInstalled: () => true,
        dispatchPty: (input) => {
          assert.equal(input.taskId, 'agent-new-claude');
          return {
            status: 'created',
            ptyKey: 'pty-claude-1',
            sessionId: '11111111-2222-3333-4444-555555555555',
            provider: 'claude',
            cwd: input.cwd,
          };
        },
      });
      assert.equal(claudeResult.status, 'dispatched');
      assert.equal(
        agentsRepository.getAgent('agent-new-claude')?.sessionId,
        '11111111-2222-3333-4444-555555555555',
      );

      // 6. Missing CLI / dispatch throw / unsupported provider degrade gracefully without throwing.
      const fallbackAgent = await service.createAgent({
        id: 'agent-no-cli',
        name: '无 CLI 容器员工',
        provider: 'agy',
        skipSessionBootstrap: true,
      });
      const missingCliRes = bootstrapNewAgentSession({
        agent: fallbackAgent,
        agentsRepository,
        broadcast: () => undefined,
        isProviderInstalled: () => false,
        dispatchPty: () => {
          throw new Error('must not be called when CLI is absent');
        },
      });
      assert.deepEqual(missingCliRes, { status: 'skipped', reason: 'cli_not_installed' });

      const throwRes = bootstrapNewAgentSession({
        agent: fallbackAgent,
        agentsRepository,
        broadcast: () => undefined,
        isProviderInstalled: () => true,
        dispatchPty: () => {
          throw new Error('node-pty spawn failed');
        },
      });
      assert.equal(throwRes.status, 'failed');
      assert.equal(agentsRepository.getAgent('agent-no-cli')?.sessionId, null);

      const cursorAgent = await service.createAgent({
        id: 'agent-cursor',
        name: 'Cursor 员工',
        provider: 'cursor',
        skipSessionBootstrap: true,
      });
      const unsupportedRes = bootstrapNewAgentSession({
        agent: cursorAgent,
        agentsRepository,
        broadcast: () => undefined,
      });
      assert.deepEqual(unsupportedRes, { status: 'skipped', reason: 'unsupported_provider' });

      // 7. Rejection inside async `onAgentCreated` hook never fails `createAgent` or crashes process.
      hookImpl = async () => {
        throw new Error('boom inside async hook');
      };
      const resilientAgent = await service.createAgent({
        id: 'agent-resilient',
        name: '兜底员工',
        provider: 'agy',
      });
      assert.equal(resilientAgent.id, 'agent-resilient');
      await new Promise((resolve) => setTimeout(resolve, 15));
    } finally {
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('enforces AGENT_BUSY 409 on runtime config updates (busy & userTypingActive), rolls back races, and recycles idle PTYs with runtime_config_updated', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agents-busy-guard-'));
    const { db, agentsRepository } = createMemoryRepos('node-self');
    try {
      let callIndex = 0;
      let flipBusyOnSecondCheck = false;
      let flipTypingOnSecondCheck = false;
      let isBusy = true;
      let isUserTyping = false;
      let isAlive = true;
      const broadcasts: Array<Record<string, unknown>> = [];
      const stopped: Array<{
        agentId: string;
        sessionId?: string | null;
        provider?: string | null;
        closeReason?: string | null;
      }> = [];

      const service = createAgentsService({
        nodeId: 'node-self',
        nodeName: 'Local Mac',
        workbenchRoot: root,
        agentsRepository,
        broadcast: (payload) => {
          broadcasts.push(payload);
        },
        listAllPtySnapshots: (): ManagedPtyStatusSnapshot[] => {
          callIndex += 1;
          const busyNow = flipBusyOnSecondCheck && callIndex >= 2 ? true : isBusy;
          const typingNow = flipTypingOnSecondCheck && callIndex >= 2 ? true : isUserTyping;
          return [
            {
              taskId: null,
              agentId: 'eng-runtime',
              provider: 'codex',
              sessionId: 'sess-rt-1',
              ptyKey: 'codex::sess-rt-1',
              cwd: root,
              alive: isAlive,
              attachedClients: 0,
              busy: busyNow,
              state: busyNow ? 'running' : isAlive ? 'idle' : 'exited',
              turnCompleted: !busyNow,
              recentOutput: '',
              lastOutputAt: null,
              lastDispatchedAt: null,
              userTypingActive: typingNow,
              externalLockDetected: false,
              agySummary: null,
            },
          ];
        },
        stopManagedPtysForAgent: async (input) => {
          stopped.push(input);
          isAlive = false;
          return { stoppedCount: 1, ptyKeys: ['codex::sess-rt-1'] };
        },
      });

      await service.createAgent({
        id: 'eng-runtime',
        name: '运行态专员',
        provider: 'codex',
        model: 'gpt-6.3-astra',
        reasoningEffort: 'medium',
        sessionId: 'sess-rt-1',
        skipSessionBootstrap: true,
      });

      // 1. Busy blocks model/effort/provider changes with 409 AGENT_BUSY
      await assert.rejects(
        () => service.updateAgent('eng-runtime', { model: 'gpt-6.2-sol' }),
        (err: unknown) =>
          Boolean(
            err
            && typeof err === 'object'
            && (err as { statusCode?: number }).statusCode === 409
            && (err as { code?: string }).code === 'AGENT_BUSY',
          ),
      );
      assert.equal(stopped.length, 0);

      // 1b. Idle PTY with unsubmitted user draft (`userTypingActive`) also blocks with 409 AGENT_BUSY
      isBusy = false;
      isUserTyping = true;
      await assert.rejects(
        () => service.updateAgent('eng-runtime', { model: 'gpt-6.2-sol' }),
        (err: unknown) =>
          Boolean(
            err
            && typeof err === 'object'
            && (err as { statusCode?: number }).statusCode === 409
            && (err as { code?: string }).code === 'AGENT_BUSY'
            && (err as { details?: { userTypingActive?: boolean } }).details?.userTypingActive === true
            && String((err as { message?: string }).message ?? '').includes('草稿'),
          ),
      );
      assert.equal(stopped.length, 0);
      assert.equal(service.readAgent('eng-runtime')?.model, 'gpt-6.3-astra');

      // 2. Non-runtime updates (name, everstone) still succeed while busy or typing
      isBusy = true;
      isUserTyping = false;
      const renamed = await service.updateAgent('eng-runtime', { name: '忙碌改名专员', everstone: true });
      assert.equal(renamed.name, '忙碌改名专员');
      assert.equal(renamed.everstone, true);
      assert.equal(stopped.length, 0);

      // 3a. Race-window protection (idle -> busy mid-update): rolls back DB atomically & rejects 409 AGENT_BUSY (never silent 200)
      isBusy = false;
      isUserTyping = false;
      isAlive = true;
      callIndex = 0;
      flipBusyOnSecondCheck = true;
      const broadcastsBeforeBusyRace = broadcasts.length;
      await assert.rejects(
        () =>
          service.updateAgent('eng-runtime', {
            name: '并发转忙专员',
            reasoningEffort: 'high',
          }),
        (err: unknown) =>
          Boolean(
            err
            && typeof err === 'object'
            && (err as { statusCode?: number }).statusCode === 409
            && (err as { code?: string }).code === 'AGENT_BUSY',
          ),
      );
      assert.equal(stopped.length, 0);
      assert.equal(broadcasts.length, broadcastsBeforeBusyRace);
      const afterBusyRace = service.readAgent('eng-runtime');
      assert.equal(afterBusyRace?.name, '忙碌改名专员');
      assert.equal(afterBusyRace?.reasoningEffort, 'medium');
      assert.equal(afterBusyRace?.sessionId, 'sess-rt-1');

      // 3b. Race-window protection (idle -> userTypingActive mid-update): rolls back DB atomically & rejects 409 AGENT_BUSY
      flipBusyOnSecondCheck = false;
      flipTypingOnSecondCheck = true;
      callIndex = 0;
      const broadcastsBeforeTypingRace = broadcasts.length;
      await assert.rejects(
        () => service.updateAgent('eng-runtime', { reasoningEffort: 'high' }),
        (err: unknown) =>
          Boolean(
            err
            && typeof err === 'object'
            && (err as { statusCode?: number }).statusCode === 409
            && (err as { code?: string }).code === 'AGENT_BUSY'
            && (err as { details?: { userTypingActive?: boolean } }).details?.userTypingActive === true,
          ),
      );
      assert.equal(stopped.length, 0);
      assert.equal(broadcasts.length, broadcastsBeforeTypingRace);
      assert.equal(service.readAgent('eng-runtime')?.reasoningEffort, 'medium');

      // 4. Clean idle update recycles alive idle PTY with `runtime_config_updated` closeReason and keeps sessionId intact
      flipTypingOnSecondCheck = false;
      isBusy = false;
      isUserTyping = false;
      isAlive = true;
      const idleUpdated = await service.updateAgent('eng-runtime', { reasoningEffort: 'xhigh' });
      assert.equal(idleUpdated.reasoningEffort, 'xhigh');
      assert.equal(idleUpdated.sessionId, 'sess-rt-1');
      assert.equal(stopped.length, 1);
      assert.deepEqual(stopped[0], {
        agentId: 'eng-runtime',
        sessionId: 'sess-rt-1',
        provider: 'codex',
        closeReason: 'runtime_config_updated',
      });
    } finally {
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('replicates agent model & reasoningEffort across P2P sync, preserves values on legacy frames, and reconciles on upgrade boot', async () => {
    const winRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-p2p-model-win-'));
    const macRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-p2p-model-mac-'));
    const winEnv = createMemoryRepos('node-win');
    const macEnv = createMemoryRepos('node-mac');
    try {
      // 1. Full P2P sync roundtrip: Win emits model & reasoningEffort -> Mac applies and exposes via listAgents & getAgent
      const winService = createAgentsService({
        workbenchRoot: winRoot,
        agentsRepository: winEnv.agentsRepository,
        tasksRepository: winEnv.tasksRepository,
        syncService: winEnv.syncService,
        nodeId: 'node-win',
        nodeName: 'Win主机',
      });
      const macService = createAgentsService({
        workbenchRoot: macRoot,
        agentsRepository: macEnv.agentsRepository,
        tasksRepository: macEnv.tasksRepository,
        syncService: macEnv.syncService,
        nodeId: 'node-mac',
        nodeName: 'Mac主机',
        nodesService: {
          getSelfId: () => 'node-mac',
          getSelfDisplayName: () => 'Mac主机',
          isPeerOnline: (peerId) => peerId === 'node-win',
          listStoredRemoteNodes: () => [
            {
              id: 'node-win',
              peerId: 'node-win',
              name: 'Win主机',
              url: 'https://10.0.0.218:3443',
              token: 'tok-win',
              insecureTls: false,
              createdAt: '2026-12-16T00:00:00.000Z',
              updatedAt: '2026-12-16T00:00:00.000Z',
            },
          ],
        },
      });

      const created = await winService.createAgent({
        id: '_friday',
        name: '固拉多',
        isCoordinator: true,
        provider: 'agy',
        model: 'gemini-4-neon',
        reasoningEffort: 'medium',
        avatarPokemonId: 383,
        sessionId: 'sess-groudon',
        skipSessionBootstrap: true,
      });
      assert.equal(created.model, 'gemini-4-neon');
      assert.equal(created.reasoningEffort, 'medium');

      await winService.updateAgent('_friday', {
        model: 'gemini-4-carbon',
        reasoningEffort: 'high',
      });

      const winOps = winEnv.syncService.getChangesSince(0, { limit: 100 }).ops;
      macEnv.syncService.applySyncOps(winOps, { isReplay: false });

      const repOnMac = macEnv.syncRepo.getReplicatedAgent('node-win', '_friday');
      assert.equal(repOnMac?.model, 'gemini-4-carbon');
      assert.equal(repOnMac?.reasoningEffort, 'high');

      const listedAll = await macService.listAgents({ scope: 'all', includeArchived: true });
      const listedGroudon = listedAll.agents.find((a) => a.nodeId === 'node-win' && a.id === '_friday');
      assert.equal(listedGroudon?.model, 'gemini-4-carbon');
      assert.equal(listedGroudon?.reasoningEffort, 'high');

      const fetchedGroudon = await macService.getAgent('_friday', 'node-win');
      assert.equal(fetchedGroudon?.model, 'gemini-4-carbon');
      assert.equal(fetchedGroudon?.reasoningEffort, 'high');

      // 3. Legacy peer sync frames (e.g. v3.5.13 omitting `model` / `reasoningEffort`):
      //    - Existing row must retain its saved model & reasoningEffort
      //    - Brand-new row stores null / null
      //    - Explicit null clears the stored values
      const currentRev = repOnMac!.rev;
      macEnv.syncService.applySyncOps(
        [
          {
            originPeerId: 'node-win',
            originEpoch: 'legacy-epoch',
            originSeq: 1,
            hlc: '1800000000100_0000_node-win',
            domain: 'agent',
            entityKey: 'node-win:_friday',
            opType: 'upsert',
            payload: {
              ownerPeerId: 'node-win',
              agentId: '_friday',
              name: '固拉多(旧帧)',
              isCoordinator: true,
              avatarPokemonId: 383,
              level: 50,
              exp: 100,
              totalTokens: 500000,
              everstone: false,
              status: 'active',
              boundSessionId: 'sess-groudon',
              provider: 'agy',
              rev: currentRev + 1,
              deletedAt: null,
            },
          },
          {
            originPeerId: 'node-xiaoxin',
            originEpoch: 'legacy-xx',
            originSeq: 1,
            hlc: '1800000000101_0000_node-xiaoxin',
            domain: 'agent',
            entityKey: 'node-xiaoxin:xx-legacy',
            opType: 'upsert',
            payload: {
              ownerPeerId: 'node-xiaoxin',
              agentId: 'xx-legacy',
              name: '小新旧版员工',
              isCoordinator: false,
              avatarPokemonId: 25,
              level: 10,
              exp: 0,
              totalTokens: 0,
              everstone: false,
              status: 'active',
              boundSessionId: null,
              provider: 'codex',
              rev: 1,
              deletedAt: null,
            },
          },
        ],
        { isReplay: false },
      );

      const preservedOnMac = macEnv.syncRepo.getReplicatedAgent('node-win', '_friday');
      assert.equal(preservedOnMac?.name, '固拉多(旧帧)');
      assert.equal(preservedOnMac?.model, 'gemini-4-carbon', 'legacy frame omitting model must preserve existing value');
      assert.equal(
        preservedOnMac?.reasoningEffort,
        'high',
        'legacy frame omitting reasoningEffort must preserve existing value',
      );

      const newLegacyOnMac = macEnv.syncRepo.getReplicatedAgent('node-xiaoxin', 'xx-legacy');
      assert.equal(newLegacyOnMac?.model, null);
      assert.equal(newLegacyOnMac?.reasoningEffort, null);

      macEnv.syncService.applySyncOps(
        [
          {
            originPeerId: 'node-win',
            originEpoch: 'modern-epoch',
            originSeq: 1,
            hlc: '1800000000200_0000_node-win',
            domain: 'agent',
            entityKey: 'node-win:_friday',
            opType: 'upsert',
            payload: {
              ownerPeerId: 'node-win',
              agentId: '_friday',
              name: '固拉多',
              isCoordinator: true,
              avatarPokemonId: 383,
              level: 50,
              exp: 100,
              totalTokens: 500000,
              everstone: false,
              status: 'active',
              boundSessionId: 'sess-groudon',
              provider: 'agy',
              model: null,
              reasoningEffort: null,
              rev: currentRev + 2,
              deletedAt: null,
            },
          },
        ],
        { isReplay: false },
      );
      const clearedOnMac = macEnv.syncRepo.getReplicatedAgent('node-win', '_friday');
      assert.equal(clearedOnMac?.model, null, 'explicit null must clear model');
      assert.equal(clearedOnMac?.reasoningEffort, null, 'explicit null must clear reasoningEffort');

      // 4. Startup upgrade reconciliation: local workbench_agents has model/reasoning_effort while
      //    replicated_agents has pre-upgrade NULLs -> ensureStartupCoordinator emits upsert op once (idempotent)
      winEnv.db
        .prepare('UPDATE workbench_agents SET exp_tokens = 1500000 WHERE id = ?')
        .run('_friday');
      winEnv.db
        .prepare('UPDATE replicated_agents SET model = NULL, reasoning_effort = NULL WHERE owner_peer_id = ? AND agent_id = ?')
        .run('node-win', '_friday');
      const seqBeforeBoot = winEnv.syncRepo.getLocalChangeSeq();

      const firstBoot = await winService.ensureStartupCoordinator();
      assert.deepEqual(firstBoot.reconciledRuntimeSyncAgentIds, ['_friday']);
      const repAfterBoot = winEnv.syncRepo.getReplicatedAgent('node-win', '_friday');
      assert.equal(repAfterBoot?.model, 'gemini-4-carbon');
      assert.equal(repAfterBoot?.reasoningEffort, 'high');
      assert.ok((repAfterBoot?.level ?? 1) > 1, 'reconciled upsert must preserve hydrated progression level');
      assert.equal(repAfterBoot?.totalTokens, 1500000);

      // Replaying the startup-reconciled ops delivers the upgraded runtime config to Mac automatically
      const bootOps = winEnv.syncService.getChangesSince(seqBeforeBoot, { limit: 50 }).ops;
      assert.ok(bootOps.length >= 1, 'startup reconciliation must emit a sync op');
      // Bump Mac's rev baseline check: simulate realistic upgrade where Mac had older rev before boot
      macEnv.db
        .prepare('UPDATE replicated_agents SET rev = 1, model = NULL, reasoning_effort = NULL WHERE owner_peer_id = ? AND agent_id = ?')
        .run('node-win', '_friday');
      macEnv.syncService.applySyncOps(bootOps, { isReplay: false });
      const syncedToMacAfterBoot = await macService.getAgent('_friday', 'node-win');
      assert.equal(syncedToMacAfterBoot?.model, 'gemini-4-carbon');
      assert.equal(syncedToMacAfterBoot?.reasoningEffort, 'high');

      // Second boot is strictly idempotent: no duplicate sync op emitted
      const seqAfterFirstBoot = winEnv.syncRepo.getLocalChangeSeq();
      const secondBoot = await winService.ensureStartupCoordinator();
      assert.equal(secondBoot.reconciledRuntimeSyncAgentIds, undefined);
      assert.equal(winEnv.syncRepo.getLocalChangeSeq(), seqAfterFirstBoot);
    } finally {
      winEnv.db.close();
      macEnv.db.close();
      fs.rmSync(winRoot, { recursive: true, force: true });
      fs.rmSync(macRoot, { recursive: true, force: true });
    }
  });

  it('resetAgentSession archives current model and reasoningEffort on manual_reset history row', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agent-reset-model-'));
    const env = createMemoryRepos('node-local-test');
    try {
      const service = createAgentsService({
        workbenchRoot: tempRoot,
        nodeId: 'node-local-test',
        agentsRepository: env.agentsRepository,
        tasksRepository: env.tasksRepository,
        listAllPtySnapshots: () => [],
        broadcast: () => undefined,
        collectSessionTokens: async () => 320,
        stopManagedPtysForAgent: async () => ({ stoppedCount: 0, ptyKeys: [] }),
      });

      const created = await service.createAgent({
        id: 'reset-model-worker',
        name: '重置测试员',
        provider: 'codex',
        model: 'gpt-5.4',
        reasoningEffort: 'high',
        serviceTier: 'priority',
        sessionId: 'c3c30000-0000-4000-8000-000000000001',
        skipSessionBootstrap: true,
      });

      const resetResult = await service.resetAgentSession(created.id);
      assert.equal(resetResult.ok, true);
      assert.equal(resetResult.agent.sessionId, null);
      assert.equal(resetResult.agent.model, 'gpt-5.4');
      assert.equal(resetResult.agent.reasoningEffort, 'high');
      assert.equal(resetResult.agent.serviceTier, 'priority');

      const dbRows = env.agentsRepository.listAgentSessionHistory({
        agentId: created.id,
        nodeId: 'node-local-test',
      });
      assert.equal(dbRows.length, 1);
      assert.equal(dbRows[0].switchReason, 'manual_reset');
      assert.equal(dbRows[0].sessionId, 'c3c30000-0000-4000-8000-000000000001');
      assert.equal(dbRows[0].model, 'gpt-5.4');
      assert.equal(dbRows[0].reasoningEffort, 'high');
      assert.equal(dbRows[0].serviceTier, 'priority');

      const publicHistory = await service.listAgentSessionHistory(created.id);
      assert.equal(publicHistory.history.length, 1);
      assert.equal(publicHistory.history[0].switchReason, 'manual_reset');
      assert.equal(publicHistory.history[0].model, 'gpt-5.4');
      assert.equal(publicHistory.history[0].reasoningEffort, 'high');
      assert.equal(publicHistory.history[0].serviceTier, 'priority');
    } finally {
      env.db.close();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('v3.5.22: serviceTier PATCH enforces busy 409 guard, recycles idle PTY, resets on provider change, and syncs across peers', async () => {
    const winRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-tier-sync-win-'));
    const macRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-tier-sync-mac-'));
    const winEnv = createMemoryRepos('node-win');
    const macEnv = createMemoryRepos('node-mac');
    try {
      let busy = true;
      const stopped: Array<{ agentId: string; closeReason?: string | null }> = [];
      const winService = createAgentsService({
        workbenchRoot: winRoot,
        nodeId: 'node-win',
        agentsRepository: winEnv.agentsRepository,
        tasksRepository: winEnv.tasksRepository,
        syncService: winEnv.syncService,
        listAllPtySnapshots: () => [
          {
            taskId: null,
            agentId: 'codex-tier-sync',
            provider: 'codex',
            sessionId: 'sess-tier-1',
            ptyKey: 'codex::sess-tier-1',
            cwd: winRoot,
            alive: true,
            attachedClients: 0,
            busy,
            state: busy ? 'running' : 'idle',
            turnCompleted: !busy,
            recentOutput: '',
            lastOutputAt: null,
            lastDispatchedAt: null,
            userTypingActive: false,
            externalLockDetected: false,
            agySummary: null,
          },
        ],
        stopManagedPtysForAgent: async (input) => {
          stopped.push({ agentId: input.agentId, closeReason: input.closeReason });
          return { stoppedCount: 1, ptyKeys: ['codex::sess-tier-1'] };
        },
        broadcast: () => undefined,
      });
      const macService = createAgentsService({
        workbenchRoot: macRoot,
        nodeId: 'node-mac',
        agentsRepository: macEnv.agentsRepository,
        tasksRepository: macEnv.tasksRepository,
        syncService: macEnv.syncService,
        listAllPtySnapshots: () => [],
        broadcast: () => undefined,
      });

      const created = await winService.createAgent({
        id: 'codex-tier-sync',
        name: '极速水箭龟',
        provider: 'codex',
        model: 'gpt-6.3-astra',
        reasoningEffort: 'high',
        serviceTier: 'default',
        sessionId: 'sess-tier-1',
        skipSessionBootstrap: true,
      });
      assert.equal(created.serviceTier, 'default');

      // 1. Busy PTY rejects serviceTier-only PATCH with 409 AGENT_BUSY.
      await assert.rejects(
        () => winService.updateAgent(created.id, { serviceTier: 'priority' }),
        (err: unknown) => (err as { code?: string; statusCode?: number })?.code === 'AGENT_BUSY'
          && (err as { statusCode?: number })?.statusCode === 409,
      );

      // 2. Idle PTY allows serviceTier PATCH, preserves sessionId, recycles PTY, and emits sync op.
      busy = false;
      const seqBefore = winEnv.syncRepo.getLocalChangeSeq();
      const updated = await winService.updateAgent(created.id, { serviceTier: 'priority' });
      assert.equal(updated.serviceTier, 'priority');
      assert.equal(updated.sessionId, 'sess-tier-1');
      assert.equal(stopped.length, 1);
      assert.equal(stopped[0]?.closeReason, 'runtime_config_updated');

      const ops = winEnv.syncService.getChangesSince(seqBefore, { limit: 20 }).ops;
      macEnv.syncService.applySyncOps(ops, { isReplay: false });
      const repOnMac = macEnv.syncRepo.getReplicatedAgent('node-win', created.id);
      assert.equal(repOnMac?.serviceTier, 'priority');
      const hydratedRemote = await macService.getAgent(created.id, 'node-win');
      assert.equal(hydratedRemote?.serviceTier, 'priority');

      // 3. Legacy peer op omitting serviceTier preserves existing replicated serviceTier.
      const nextRev = (repOnMac?.rev ?? 1) + 1;
      macEnv.syncService.applySyncOps(
        [
          {
            originPeerId: 'node-win',
            originEpoch: 'legacy-epoch',
            originSeq: 1,
            hlc: '1800000000900_0000_node-win',
            domain: 'agent',
            entityKey: `node-win:${created.id}`,
            opType: 'upsert',
            payload: {
              ownerPeerId: 'node-win',
              agentId: created.id,
              name: '极速水箭龟',
              provider: 'codex',
              model: 'gpt-6.3-astra',
              reasoningEffort: 'high',
              rev: nextRev,
              deletedAt: null,
            },
          },
        ],
        { isReplay: false },
      );
      assert.equal(macEnv.syncRepo.getReplicatedAgent('node-win', created.id)?.serviceTier, 'priority');

      // 4. Changing provider without explicit serviceTier resets serviceTier to null.
      const switchedProvider = await winService.updateAgent(created.id, { provider: 'claude' });
      assert.equal(switchedProvider.provider, 'claude');
      assert.equal(switchedProvider.serviceTier, null);
    } finally {
      winEnv.db.close();
      macEnv.db.close();
      fs.rmSync(winRoot, { recursive: true, force: true });
      fs.rmSync(macRoot, { recursive: true, force: true });
    }
  });
});
