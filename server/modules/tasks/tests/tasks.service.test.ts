import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import Database from 'better-sqlite3';
import express from 'express';

import { createAgentsRouter, createAgentsService } from '@/modules/agents/index.js';
import {
  createGroupChatRepository,
  createWorkbenchAgentsRepository,
  createWorkbenchTasksRepository,
  GROUP_CHANNELS_TABLE_SCHEMA_SQL,
  GROUP_CURSORS_TABLE_SCHEMA_SQL,
  GROUP_MESSAGES_TABLE_SCHEMA_SQL,
  WORKBENCH_AGENTS_TABLES_SCHEMA_SQL,
  WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
} from '@/modules/database/index.js';
import { createGroupChatService } from '@/modules/group-chat/index.js';
import { createTasksRouter } from '@/modules/tasks/tasks.routes.js';
import {
  buildFridayAgentsTemplate,
  buildTaskAgentsTemplate,
  createTasksService,
  ensureFridayBootstrap,
  normalizeRepos,
} from '@/modules/tasks/tasks.service.js';

function createMemoryTasksRepo() {
  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);
  db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
  return {
    db,
    repository: createWorkbenchTasksRepository(() => db),
    agentsRepository: createWorkbenchAgentsRepository(() => db),
  };
}

function createTempWorkbench() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-tasks-test-'));
  fs.mkdirSync(path.join(root, 'claudecodeui'), { recursive: true });
  fs.mkdirSync(path.join(root, 'app-core'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tasks'), { recursive: true });
  return root;
}

async function startRouterServer(router: express.Router): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const app = express();
  app.use(express.json());
  app.use('/api/tasks', router);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

test('tasks service persists tasks in SQLite without writing task.yaml or ordinary project AGENTS.md, and broadcasts updates', async () => {
  const root = createTempWorkbench();
  const { db, repository } = createMemoryTasksRepo();
  const broadcasts: Record<string, unknown>[] = [];
  const service = createTasksService({
    workbenchRoot: root,
    repository,
    nodeName: 'Test-Mac',
    broadcast: (payload) => broadcasts.push(payload),
    ensureWorkbenchProject: () => 'proj-wb',
    resolveRepoProjectId: (repoPath) => `proj-${path.basename(repoPath)}`,
  });

  try {
    const created = await service.createTask({
      id: 'agent-kanban',
      title: 'Agent 管理看板',
      status: 'in_progress',
      priority: 'high',
      repos: ['claudecodeui'],
      description: '把多仓与多 Agent 会话收敛到任务看板。',
      checklist: [
        { text: '后端接口', done: false },
        { text: '前端看板', done: false },
      ],
    });

    assert.equal(created.id, 'agent-kanban');
    assert.equal(created.status, 'in_progress');
    assert.equal(created.description, '把多仓与多 Agent 会话收敛到任务看板。');
    assert.equal(created.checklist.total, 2);
    assert.equal(created.checklist.done, 0);
    assert.equal(created.checklistItems?.length, 2);

    // Ordinary projects create their task directory without writing task.yaml or AGENTS.md.
    assert.equal(fs.existsSync(created.taskDir), true);
    assert.equal(fs.existsSync(path.join(created.taskDir, 'task.yaml')), false);
    assert.equal(fs.existsSync(path.join(created.taskDir, 'AGENTS.md')), false);

    // Update status, bind session, toggle checklist item, attach artifact.
    await service.updateTask('agent-kanban', { status: 'done', repos: ['claudecodeui', 'app-core'] });
    const bound = await service.bindSession('agent-kanban', { provider: 'agy', id: 'conv-123', label: '设计讨论' });
    const firstItemId = created.checklistItems![0].id;
    const toggled = await service.updateChecklistItem('agent-kanban', firstItemId, { done: true });
    const attached = await service.addArtifact('agent-kanban', {
      path: 'tasks/agent-kanban/sandbox/report.md',
      label: '压测报告',
    });

    assert.equal(bound.status, 'done');
    assert.deepEqual(bound.repos, ['claudecodeui', 'app-core']);
    assert.equal(bound.sessions.length, 1);
    assert.equal(bound.sessions[0].id, 'conv-123');
    assert.equal(toggled.task.checklist.done, 1);
    assert.equal(toggled.task.checklist.total, 2);
    assert.equal(attached.task.artifacts?.length, 1);
    assert.equal(attached.task.artifacts?.[0].label, '压测报告');

    const payload = await service.listTasksPayload();
    assert.equal(payload.workbenchProjectId, 'proj-wb');
    assert.equal(payload.tasks.length, 1);
    assert.deepEqual(payload.availableRepos.map((repo) => repo.name), ['app-core', 'claudecodeui']);

    const unbound = await service.unbindSession('agent-kanban', 'conv-123', 'agy');
    assert.equal(unbound.sessions.length, 0);
    assert.ok(broadcasts.length >= 5);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('migrateLegacyTasksToDatabase idempotently imports task.yaml + README.md checklists, preserves existing files, and does not generate ordinary project AGENTS.md', async () => {
  const root = createTempWorkbench();
  const { db, repository } = createMemoryTasksRepo();
  const service = createTasksService({
    workbenchRoot: root,
    repository,
    nodeName: 'Mac-Dev',
    broadcast: () => undefined,
    ensureWorkbenchProject: () => 'proj-wb',
    resolveRepoProjectId: () => null,
  });

  try {
    // Seed legacy tasks on disk: _friday (with custom AGENTS.md), legacy-parent (with backlog status & README checklist & sandbox), legacy-child (with parentId & waiting status).
    const fridayDir = path.join(root, 'tasks', '_friday');
    fs.mkdirSync(fridayDir, { recursive: true });
    const customFridayAgents = '# Custom Friday AGENTS\nNEVER OVERWRITE!\n';
    fs.writeFileSync(path.join(fridayDir, 'AGENTS.md'), customFridayAgents, 'utf8');
    fs.writeFileSync(
      path.join(fridayDir, 'task.yaml'),
      'id: _friday\ntitle: 星期五\nstatus: in_progress\npriority: high\nrepos: []\nsessions:\n  - provider: agy\n    id: friday-conv-1\n    label: 主控\n',
      'utf8',
    );

    const parentDir = path.join(root, 'tasks', 'legacy-parent');
    fs.mkdirSync(path.join(parentDir, 'sandbox'), { recursive: true });
    const legacyReadme = '# 任务：老任务迁移测试\n\n## 目标\n\n平滑迁移所有历史任务与会话。\n\n## 当前进展\n\n- [x] 第一步\n- [ ] 第二步\n';
    fs.writeFileSync(path.join(parentDir, 'README.md'), legacyReadme, 'utf8');
    fs.writeFileSync(path.join(parentDir, 'sandbox', 'keep.txt'), 'keep me\n', 'utf8');
    fs.writeFileSync(
      path.join(parentDir, 'task.yaml'),
      'id: legacy-parent\ntitle: 老任务迁移测试\nstatus: backlog\npriority: high\nrepos:\n  - claudecodeui\nsessions:\n  - provider: codex\n    id: sess-old-1\n    label: 旧会话\n',
      'utf8',
    );

    const childDir = path.join(root, 'tasks', 'legacy-child');
    fs.mkdirSync(childDir, { recursive: true });
    fs.writeFileSync(
      path.join(childDir, 'task.yaml'),
      'id: legacy-child\ntitle: 老子任务\nparentId: legacy-parent\nstatus: waiting\npriority: low\nrepos: []\nsessions: []\n',
      'utf8',
    );

    // 1st migration imports all 3 tasks; ordinary projects do NOT auto-generate AGENTS.md, and existing _friday/AGENTS.md is preserved.
    const first = await service.migrateLegacyTasksToDatabase();
    assert.ok(first.importedTaskIds.includes('_friday'));
    assert.ok(first.importedTaskIds.includes('legacy-parent'));
    assert.ok(first.importedTaskIds.includes('legacy-child'));
    assert.deepEqual(first.backfilledAgentsTaskIds, []);
    assert.equal(fs.existsSync(path.join(parentDir, 'AGENTS.md')), false);
    assert.equal(fs.existsSync(path.join(childDir, 'AGENTS.md')), false);

    // Verify existing files untouched.
    assert.equal(fs.readFileSync(path.join(fridayDir, 'AGENTS.md'), 'utf8'), customFridayAgents);
    assert.equal(fs.readFileSync(path.join(parentDir, 'README.md'), 'utf8'), legacyReadme);
    assert.equal(fs.readFileSync(path.join(parentDir, 'sandbox', 'keep.txt'), 'utf8'), 'keep me\n');

    // Verify imported SQLite state.
    const parent = await service.readTask('legacy-parent');
    assert.ok(parent);
    assert.equal(parent.status, 'in_progress'); // backlog normalized
    assert.equal(parent.description, '平滑迁移所有历史任务与会话。');
    assert.deepEqual(parent.repos, ['claudecodeui']);
    assert.deepEqual(parent.sessions, [{ provider: 'codex', id: 'sess-old-1', label: '旧会话' }]);
    assert.deepEqual(parent.checklist, { done: 1, total: 2 });
    assert.equal(parent.checklistItems?.[0].text, '第一步');
    assert.equal(parent.checklistItems?.[0].done, true);
    assert.equal(parent.checklistItems?.[1].text, '第二步');
    assert.equal(parent.checklistItems?.[1].done, false);

    const child = await service.readTask('legacy-child');
    assert.ok(child);
    assert.equal(child.parentId, 'legacy-parent');
    assert.equal(child.status, 'in_progress'); // waiting normalized

    // 2nd migration is a pure idempotent no-op.
    const second = await service.migrateLegacyTasksToDatabase();
    assert.deepEqual(second.importedTaskIds, []);
    assert.deepEqual(second.backfilledAgentsTaskIds, []);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('migrateLegacyTasksToDatabase backfills _friday sessions from legacy _friday/task.yaml even when ensureFridayBootstrap created an empty _friday shell first', async () => {
  const root = createTempWorkbench();
  const { db, repository } = createMemoryTasksRepo();
  const service = createTasksService({
    workbenchRoot: root,
    repository,
    nodeName: 'Mac-Dev',
    broadcast: () => undefined,
    ensureWorkbenchProject: () => 'proj-wb',
    resolveRepoProjectId: () => null,
  });

  try {
    const fridayDir = path.join(root, 'tasks', '_friday');
    fs.mkdirSync(fridayDir, { recursive: true });
    fs.writeFileSync(
      path.join(fridayDir, 'task.yaml'),
      [
        'id: _friday',
        'title: 星期五',
        'status: in_progress',
        'priority: high',
        'repos: []',
        'sessions:',
        '  - provider: agy',
        '    id: friday-high-1',
        '    label: high',
        '  - provider: codex',
        '    id: friday-fast-2',
        '    label: fast',
        '',
      ].join('\n'),
      'utf8',
    );

    // Bootstrap creates an empty `_friday` shell row in SQLite first (0 sessions).
    await service.ensureFridayBootstrap();
    const beforeMigration = await service.readTask('_friday');
    assert.ok(beforeMigration);
    assert.equal(beforeMigration.sessions.length, 0);

    // Legacy migration sees `_friday` has 0 sessions and backfills them from `_friday/task.yaml`.
    const first = await service.migrateLegacyTasksToDatabase();
    assert.ok(first.importedTaskIds.includes('_friday'));

    const afterMigration = await service.readTask('_friday');
    assert.ok(afterMigration);
    assert.deepEqual(afterMigration.sessions, [
      { provider: 'agy', id: 'friday-high-1', label: 'high' },
      { provider: 'codex', id: 'friday-fast-2', label: 'fast' },
    ]);

    // Subsequent migration runs are pure idempotent no-ops once `_friday` has sessions.
    const second = await service.migrateLegacyTasksToDatabase();
    assert.deepEqual(second.importedTaskIds, []);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('tasks service enforces 1-level parentId subtasks and pins _friday first', async () => {
  const root = createTempWorkbench();
  const { db, repository } = createMemoryTasksRepo();
  const service = createTasksService({
    workbenchRoot: root,
    repository,
    broadcast: () => undefined,
    ensureWorkbenchProject: () => 'proj-wb',
    resolveRepoProjectId: () => null,
  });

  try {
    await service.ensureFridayBootstrap();
    await service.createTask({ id: 'parent-a', title: '父任务 A', priority: 'high' });
    await service.createTask({ id: 'parent-b', title: '父任务 B', priority: 'medium' });

    const child = await service.createTask({ id: 'child-1', title: '子任务 1', parentId: 'parent-a' });
    assert.equal(child.parentId, 'parent-a');

    await assert.rejects(() => service.updateTask('parent-b', { parentId: 'parent-b' }), /own parent/i);
    await assert.rejects(() => service.createTask({ id: 'under-friday', title: '挂到星期五', parentId: '_friday' }), /_friday/);
    await assert.rejects(() => service.createTask({ id: 'grandchild', title: '二级子任务', parentId: 'child-1' }), /1 level/);
    await assert.rejects(() => service.createTask({ id: 'missing-parent', title: '父不存在', parentId: 'nope' }), /not found/);
    await assert.rejects(() => service.updateTask('parent-a', { parentId: 'parent-b' }), /already has subtasks/);

    const promoted = await service.updateTask('child-1', { parentId: null });
    assert.equal(promoted.parentId, undefined);
    const reattached = await service.updateTask('child-1', { parentId: 'parent-a' });
    assert.equal(reattached.parentId, 'parent-a');

    const payload = await service.listTasksPayload();
    assert.equal(payload.tasks[0]?.id, '_friday');
    assert.equal(payload.tasks[0]?.title, '星期五');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('REST /api/tasks supports checklist CRUD, artifact CRUD, and includeArchived filtering', async () => {
  const root = createTempWorkbench();
  const { db, repository } = createMemoryTasksRepo();
  const service = createTasksService({
    workbenchRoot: root,
    repository,
    broadcast: () => undefined,
    ensureWorkbenchProject: () => 'proj-wb',
    resolveRepoProjectId: () => null,
  });
  const server = await startRouterServer(createTasksRouter(service));

  try {
    // Create task via POST /api/tasks.
    const createRes = await fetch(`${server.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'rest-task', title: 'REST 任务', description: '测试待办与归档' }),
    });
    assert.equal(createRes.status, 201);

    // Checklist CRUD.
    const addCheckRes = await fetch(`${server.baseUrl}/api/tasks/rest-task/checklist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '写接口单测' }),
    });
    assert.equal(addCheckRes.status, 201);
    const addCheckJson = (await addCheckRes.json()) as { item: { id: number; done: boolean }; task: { checklist: { done: number; total: number } } };
    assert.equal(addCheckJson.item.done, false);
    assert.deepEqual(addCheckJson.task.checklist, { done: 0, total: 1 });

    const patchCheckRes = await fetch(`${server.baseUrl}/api/tasks/rest-task/checklist/${addCheckJson.item.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ done: true, text: '写完接口单测' }),
    });
    assert.equal(patchCheckRes.status, 200);
    const patchCheckJson = (await patchCheckRes.json()) as { item: { text: string; done: boolean }; task: { checklist: { done: number; total: number } } };
    assert.equal(patchCheckJson.item.text, '写完接口单测');
    assert.equal(patchCheckJson.item.done, true);
    assert.deepEqual(patchCheckJson.task.checklist, { done: 1, total: 1 });

    // Artifact CRUD.
    const addArtRes = await fetch(`${server.baseUrl}/api/tasks/rest-task/artifacts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'tasks/rest-task/sandbox/out.png', label: '架构图' }),
    });
    assert.equal(addArtRes.status, 201);
    const addArtJson = (await addArtRes.json()) as { artifact: { id: number; path: string }; task: { artifacts: unknown[] } };
    assert.equal(addArtJson.task.artifacts.length, 1);

    const delArtRes = await fetch(`${server.baseUrl}/api/tasks/rest-task/artifacts/${addArtJson.artifact.id}`, {
      method: 'DELETE',
    });
    assert.equal(delArtRes.status, 200);
    const delArtJson = (await delArtRes.json()) as { deleted: boolean; task: { artifacts: unknown[] } };
    assert.equal(delArtJson.deleted, true);
    assert.equal(delArtJson.task.artifacts.length, 0);

    const delCheckRes = await fetch(`${server.baseUrl}/api/tasks/rest-task/checklist/${addCheckJson.item.id}`, {
      method: 'DELETE',
    });
    assert.equal(delCheckRes.status, 200);

    // Archive task -> hidden by default in GET /api/tasks, visible with ?includeArchived=1.
    const archiveRes = await fetch(`${server.baseUrl}/api/tasks/rest-task`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'archived' }),
    });
    assert.equal(archiveRes.status, 200);

    const defaultListRes = await fetch(`${server.baseUrl}/api/tasks`);
    const defaultList = (await defaultListRes.json()) as { tasks: Array<{ id: string }> };
    assert.equal(defaultList.tasks.some((t) => t.id === 'rest-task'), false);

    const archivedListRes = await fetch(`${server.baseUrl}/api/tasks?includeArchived=1`);
    const archivedList = (await archivedListRes.json()) as { tasks: Array<{ id: string; status: string }> };
    assert.ok(archivedList.tasks.some((t) => t.id === 'rest-task' && t.status === 'archived'));
  } finally {
    await server.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ensureFridayBootstrap never overwrites existing AGENTS.md or memory.md and renders MCP instructions', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-friday-preserve-'));
  const fridayDir = path.join(root, 'tasks', '_friday');

  try {
    fs.mkdirSync(fridayDir, { recursive: true });
    const customAgents = '# Custom Friday AGENTS\nDo not touch!\n';
    const customMemory = '# Custom Friday Memory\nKeep intact!\n';
    fs.writeFileSync(path.join(fridayDir, 'AGENTS.md'), customAgents, 'utf8');

    const first = await ensureFridayBootstrap({ workbenchRoot: root, serverPort: 3100, platform: 'darwin' });
    assert.deepEqual(first.createdFiles, ['memory.md']);
    assert.equal(fs.readFileSync(path.join(fridayDir, 'AGENTS.md'), 'utf8'), customAgents);

    fs.writeFileSync(path.join(fridayDir, 'memory.md'), customMemory, 'utf8');
    const second = await ensureFridayBootstrap({ workbenchRoot: root, serverPort: 3200, platform: 'win32' });
    assert.deepEqual(second.createdFiles, []);
    assert.equal(fs.readFileSync(path.join(fridayDir, 'memory.md'), 'utf8'), customMemory);

    const darwinAgents = buildFridayAgentsTemplate({
      workbenchRoot: '/Users/alice/workbench',
      serverPort: 4123,
      platform: 'darwin',
    });
    assert.ok(darwinAgents.includes('/Users/alice/workbench/tasks/_friday'));
    assert.ok(darwinAgents.includes('http://127.0.0.1:4123/mcp/group'));
    assert.ok(darwinAgents.includes('http://127.0.0.1:4123/mcp/tasks'));
    assert.ok(darwinAgents.includes('friday-tasks'));
    assert.ok(darwinAgents.includes('in_review'));
    assert.ok(darwinAgents.includes('SUMMARY.md'));
    assert.equal(darwinAgents.includes('/api/tasks/<taskId>/dispatch'), false);

    const taskAgents = buildTaskAgentsTemplate({
      id: 'demo-task',
      title: '演示任务',
      description: '完成验证',
      nodeName: 'Win-Box',
      workbenchRoot: 'E:/my-workbench',
      platform: 'win32',
    });
    assert.ok(taskAgents.includes('E:\\my-workbench\\tasks\\demo-task'));
    assert.ok(taskAgents.includes('friday-group'));
    assert.ok(taskAgents.includes('friday-tasks'));
    assert.ok(taskAgents.includes('in_review'));
    assert.ok(taskAgents.includes('SUMMARY.md'));
    assert.ok(taskAgents.includes('不刷屏建碎片卡片'));
    assert.ok(taskAgents.includes('Win-Box'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('normalizeRepos preserves POSIX leading slash, Windows drive paths, ~/ paths, and relative repo names while rejecting traversal', async () => {
  assert.deepEqual(
    normalizeRepos([
      '/Users/wangjintao/workbench/claudecodeui',
      '///Users/wangjintao/Projects/foo///',
      '/Users/wangjintao/Projects/foo/',
      'D:\\Projects\\win-repo\\',
      '~/Projects/home-repo/',
      'claudecodeui/',
      '/',
      '///',
      '../escape',
      '/Users/wangjintao/../secret',
      '   ',
    ]),
    [
      '/Users/wangjintao/workbench/claudecodeui',
      '/Users/wangjintao/Projects/foo',
      'D:/Projects/win-repo',
      '~/Projects/home-repo',
      'claudecodeui',
    ],
  );
});

test('REST /api/tasks supports 5-state status, assigneeAgentId, project<->agent members CRUD, and POST /api/tasks/:id/close', async () => {
  const root = createTempWorkbench();
  const { db, repository, agentsRepository } = createMemoryTasksRepo();
  const service = createTasksService({
    workbenchRoot: root,
    repository,
    agentsRepository,
    nodeName: 'Mac-Hub',
    broadcast: () => undefined,
    ensureWorkbenchProject: () => 'proj-wb',
    resolveRepoProjectId: () => null,
    listAllPtySnapshots: () => [],
  });
  const server = await startRouterServer(createTasksRouter(service));

  try {
    agentsRepository.createAgent({
      id: 'friday-high',
      name: '星期五 · high',
      role: '总控',
      provider: 'agy',
      sessionId: 'f-high-sid',
      avatarPokemonId: 493,
      workspaceDir: path.join(root, 'agents', 'friday-high'),
      launchCwd: path.join(root, 'tasks', '_friday'),
    });
    agentsRepository.createAgent({
      id: 'be-dev',
      name: '后端研发',
      role: '后端',
      provider: 'agy',
      sessionId: 'be-sid',
      avatarPokemonId: 258,
      workspaceDir: path.join(root, 'agents', 'be-dev'),
      launchCwd: path.join(root, 'agents', 'be-dev'),
    });

    // 1. Create top-level project with initial `members` (pm + dev) and `todo` status.
    const createProjRes = await fetch(`${server.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'proj-v2',
        title: 'FRIDAY 2.0 升级',
        status: 'todo',
        members: [{ agentId: 'friday-high', memberRole: 'pm' }],
      }),
    });
    assert.equal(createProjRes.status, 201);
    const createdProj = (await createProjRes.json()) as {
      task: { id: string; status: string; members: Array<{ agentId: string; memberRole: string }> };
    };
    assert.equal(createdProj.task.status, 'todo');
    assert.equal(createdProj.task.members.length, 1);
    assert.equal(createdProj.task.members[0].agentId, 'friday-high');
    assert.equal(createdProj.task.members[0].memberRole, 'pm');

    // 2. Bind second member via POST /api/tasks/:id/members and list via GET /api/tasks/:id/members.
    const bindRes = await fetch(`${server.baseUrl}/api/tasks/proj-v2/members`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'be-dev', memberRole: 'dev' }),
    });
    assert.equal(bindRes.status, 201);

    const membersRes = await fetch(`${server.baseUrl}/api/tasks/proj-v2/members`);
    assert.equal(membersRes.status, 200);
    const membersJson = (await membersRes.json()) as {
      members: Array<{ agentId: string; memberRole: string; agent?: { name: string } }>;
    };
    assert.equal(membersJson.members.length, 2);
    assert.equal(membersJson.members[0].memberRole, 'pm');
    assert.equal(membersJson.members[1].agent?.name, '后端研发');

    // 3. Create subtask with `assigneeAgentId` and transition to `in_review`.
    const subRes = await fetch(`${server.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'sub-v2-api',
        title: '实现人员 API',
        parentId: 'proj-v2',
        status: 'in_review',
        assigneeAgentId: 'be-dev',
      }),
    });
    assert.equal(subRes.status, 201);
    const subJson = (await subRes.json()) as { task: { status: string; assigneeAgentId: string } };
    assert.equal(subJson.task.status, 'in_review');
    assert.equal(subJson.task.assigneeAgentId, 'be-dev');

    // Filter GET /api/tasks by 5-state status and assigneeAgentId.
    const filterRes = await fetch(`${server.baseUrl}/api/tasks?status=in_review&assigneeAgentId=be-dev`);
    assert.equal(filterRes.status, 200);
    const filterJson = (await filterRes.json()) as { tasks: Array<{ id: string; assigneeAgentId: string }> };
    assert.equal(filterJson.tasks.length, 1);
    assert.equal(filterJson.tasks[0].id, 'sub-v2-api');

    // 4. Unbind single member via DELETE /api/tasks/:id/members/:agentId.
    const unbindRes = await fetch(`${server.baseUrl}/api/tasks/proj-v2/members/friday-high`, {
      method: 'DELETE',
    });
    assert.equal(unbindRes.status, 200);
    const unbindJson = (await unbindRes.json()) as { removed: boolean; task: { members: unknown[] } };
    assert.equal(unbindJson.removed, true);
    assert.equal(unbindJson.task.members.length, 1);

    // 5. Close project via POST /api/tasks/:id/close (summarize_and_archive):
    //    unbinds remaining active members, archives project, and returns notifyMembers!
    const closeRes = await fetch(`${server.baseUrl}/api/tasks/proj-v2/close`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'summarize_and_archive' }),
    });
    assert.equal(closeRes.status, 200);
    const closeJson = (await closeRes.json()) as {
      mode: string;
      task: { status: string; members: unknown[] };
      unboundMembers: Array<{ agentId: string }>;
      notifyMembers: Array<{ agentId: string }>;
    };
    assert.equal(closeJson.mode, 'summarize_and_archive');
    assert.equal(closeJson.task.status, 'archived');
    assert.equal(closeJson.task.members.length, 0);
    assert.equal(closeJson.unboundMembers.length, 1);
    assert.equal(closeJson.unboundMembers[0].agentId, 'be-dev');
    assert.equal(closeJson.notifyMembers.length, 1);
    assert.equal(closeJson.notifyMembers[0].agentId, 'be-dev');
  } finally {
    await server.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('POST /api/tasks/:taskId/group-chat creates and reuses project:<nodeId>:<taskId> channel while syncing active members', async () => {
  const root = createTempWorkbench();
  const { db, repository, agentsRepository } = createMemoryTasksRepo();
  db.exec(`
    CREATE TABLE IF NOT EXISTS group_channels (
      id TEXT PRIMARY KEY NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('group', 'dm')),
      title TEXT NOT NULL,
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
    CREATE TABLE IF NOT EXISTS group_cursors (
      reader_id TEXT PRIMARY KEY NOT NULL,
      last_message_id INTEGER NOT NULL DEFAULT 0,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);

  const groupRepo = createGroupChatRepository(() => db);
  const groupService = createGroupChatService({ repository: groupRepo, getNodeName: () => 'Mac-Hub' });
  const tasksService = createTasksService({
    workbenchRoot: root,
    repository,
    agentsRepository,
    nodeName: 'Mac-Hub',
    broadcast: () => undefined,
    ensureWorkbenchProject: () => 'proj-wb',
    resolveRepoProjectId: () => null,
    listAllPtySnapshots: () => [],
  });
  const server = await startRouterServer(
    createTasksRouter(tasksService, {
      getEnsureProjectGroupChannel: () => (input) => groupService.ensureProjectGroupChannel(input),
    }),
  );

  try {
    agentsRepository.createAgent({
      id: 'friday-high',
      name: '星期五 · high',
      role: '总控',
      provider: 'agy',
      sessionId: 'f-high-sid',
      avatarPokemonId: 493,
      workspaceDir: path.join(root, 'agents', 'friday-high'),
      launchCwd: path.join(root, 'tasks', '_friday'),
    });
    agentsRepository.createAgent({
      id: 'be-dev',
      name: '后端研发',
      role: '后端',
      provider: 'agy',
      sessionId: 'be-sid',
      avatarPokemonId: 258,
      workspaceDir: path.join(root, 'agents', 'be-dev'),
      launchCwd: path.join(root, 'agents', 'be-dev'),
    });
    agentsRepository.createAgent({
      id: 'fe-dev',
      name: '前端研发',
      role: '前端',
      provider: 'codex',
      sessionId: 'fe-sid',
      avatarPokemonId: 131,
      workspaceDir: path.join(root, 'agents', 'fe-dev'),
      launchCwd: path.join(root, 'agents', 'fe-dev'),
    });

    await tasksService.createTask({
      id: '_friday',
      title: '星期五',
      sessions: [{ provider: 'agy', id: 'f-high-sid', label: 'high' }],
    });
    await tasksService.createTask({
      id: 'proj-room',
      title: '自动驾驶重构',
      members: [
        { agentId: 'friday-high', memberRole: 'pm' },
        { agentId: 'be-dev', memberRole: 'dev' },
      ],
    });

    // 1. First POST creates `project:local:proj-room` (kind='group', title='自动驾驶重构 · 项目群') with user + pm + dev.
    const firstRes = await fetch(`${server.baseUrl}/api/tasks/proj-room/group-chat`, { method: 'POST' });
    assert.equal(firstRes.status, 201);
    const firstJson = (await firstRes.json()) as {
      ok: boolean;
      created: boolean;
      channel: {
        id: string;
        kind: string;
        title: string;
        participants: Array<{ key: string; agentId?: string; memberRole?: string; taskId?: string }>;
      };
    };
    assert.equal(firstJson.ok, true);
    assert.equal(firstJson.created, true);
    assert.equal(firstJson.channel.id, 'project:local:proj-room');
    assert.equal(firstJson.channel.kind, 'group');
    assert.equal(firstJson.channel.title, '自动驾驶重构 · 项目群');
    assert.equal(firstJson.channel.participants.length, 3);
    assert.ok(firstJson.channel.participants.some((p) => p.key === 'user:local'));
    assert.ok(firstJson.channel.participants.some((p) => p.agentId === 'friday-high' && p.memberRole === 'pm' && p.taskId === '_friday'));
    assert.ok(firstJson.channel.participants.some((p) => p.agentId === 'be-dev' && p.memberRole === 'dev'));

    // 2. Bind new member `fe-dev` and call POST again -> reuses same channel (200) & syncs new member into participants!
    await tasksService.bindTaskMember('proj-room', { agentId: 'fe-dev', memberRole: 'dev' });
    const secondRes = await fetch(`${server.baseUrl}/api/tasks/proj-room/group-chat`, { method: 'POST' });
    assert.equal(secondRes.status, 200);
    const secondJson = (await secondRes.json()) as {
      ok: boolean;
      created: boolean;
      channel: { id: string; participants: Array<{ agentId?: string }> };
    };
    assert.equal(secondJson.ok, true);
    assert.equal(secondJson.created, false);
    assert.equal(secondJson.channel.id, 'project:local:proj-room');
    assert.equal(secondJson.channel.participants.length, 4);
    assert.ok(secondJson.channel.participants.some((p) => p.agentId === 'fe-dev'));
  } finally {
    await server.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Project group chat auto-lifecycle: create with members, bind/unbind (REST & MCP), closeTask, and idempotent startup backfill', async () => {
  const root = createTempWorkbench();
  const { db, repository: tasksRepository, agentsRepository } = createMemoryTasksRepo();
  db.exec(`
    CREATE TABLE IF NOT EXISTS group_channels (
      id TEXT PRIMARY KEY NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('group', 'dm')),
      title TEXT NOT NULL,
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
    CREATE TABLE IF NOT EXISTS group_cursors (
      reader_id TEXT PRIMARY KEY NOT NULL,
      last_message_id INTEGER NOT NULL DEFAULT 0,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  const groupRepository = createGroupChatRepository(() => db);
  const groupService = createGroupChatService({
    repository: groupRepository,
    getNodeName: () => 'Mac-Test',
  });

  const wsFrames: Array<Record<string, unknown>> = [];
  groupService.attachWebSocketClient({
    readyState: 1,
    send: (payload: string) => {
      wsFrames.push(JSON.parse(payload) as Record<string, unknown>);
    },
  });

  const tasksService = createTasksService({
    workbenchRoot: root,
    repository: tasksRepository,
    agentsRepository,
    broadcast: () => undefined,
    ensureWorkbenchProject: () => 'proj-root',
    resolveRepoProjectId: () => null,
    listAllPtySnapshots: () => [],
    getEnsureProjectGroupChannel: () => (input) => groupService.ensureProjectGroupChannel(input),
    getSyncProjectGroupChannel: () => (input) => groupService.syncProjectGroupChannel(input),
  });
  const server = await startRouterServer(
    createTasksRouter(tasksService, {
      getEnsureProjectGroupChannel: () => (input) => groupService.ensureProjectGroupChannel(input),
    }),
  );

  try {
    agentsRepository.createAgent({
      id: 'friday-high',
      name: '星期五 · high',
      role: '总控',
      provider: 'agy',
      sessionId: 'f-high-sid',
      avatarPokemonId: 493,
      workspaceDir: path.join(root, 'agents', 'friday-high'),
      launchCwd: path.join(root, 'tasks', '_friday'),
    });
    agentsRepository.createAgent({
      id: 'fe-dev',
      name: '小火龙前端',
      role: '工程全栈',
      provider: 'claude',
      sessionId: 'fe-sid',
      avatarPokemonId: 4,
      workspaceDir: path.join(root, 'agents', 'fe-dev'),
      launchCwd: path.join(root, 'agents', 'fe-dev'),
    });
    agentsRepository.createAgent({
      id: 'qa-dev',
      name: '杰尼龟验收',
      role: '项目验收',
      provider: 'codex',
      sessionId: 'qa-sid',
      avatarPokemonId: 7,
      workspaceDir: path.join(root, 'agents', 'qa-dev'),
      launchCwd: path.join(root, 'agents', 'qa-dev'),
    });

    await tasksService.createTask({
      id: '_friday',
      title: '星期五',
      sessions: [{ provider: 'agy', id: 'f-high-sid', label: 'high' }],
    });

    // 1. Creating a top-level project WITH initial members auto-creates `project:local:<id>` + quiet system notice (no notification/unread).
    const createRes = await fetch(`${server.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'proj-auto',
        title: '自动建群项目',
        members: [{ agentId: 'friday-high', memberRole: 'pm' }],
      }),
    });
    assert.equal(createRes.status, 201);

    const autoChannel = groupRepository.getChannelById('project:local:proj-auto');
    assert.ok(autoChannel);
    assert.equal(autoChannel.title, '自动建群项目 · 项目群');
    assert.equal(autoChannel.participants.length, 2);
    assert.ok(autoChannel.participants.some((p) => p.agentId === 'friday-high' && p.memberRole === 'pm'));
    const initialMsgs = groupRepository.listMessages({ channelId: 'project:local:proj-auto' }).messages;
    assert.equal(initialMsgs.length, 1);
    assert.equal(initialMsgs[0].senderType, 'system');
    assert.equal(initialMsgs[0].needsUserAttention, false);
    assert.equal(wsFrames.some((frame) => frame.type === 'group_chat.notification'), false);
    assert.equal(groupService.getUserUnreadCount(), 0);

    // 2. Creating a subtask or a memberless project does NOT create a project group yet.
    await tasksService.createTask({ id: 'sub-no-group', title: '子任务不建群', parentId: 'proj-auto' });
    await tasksService.createTask({ id: 'proj-empty', title: '空成员项目' });
    assert.equal(groupRepository.getChannelById('project:local:sub-no-group'), null);
    assert.equal(groupRepository.getChannelById('project:local:proj-empty'), null);

    // 3. Binding first member to `proj-empty` via REST auto-creates its project group and posts join notice.
    const bindFirstRes = await fetch(`${server.baseUrl}/api/tasks/proj-empty/members`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'fe-dev', memberRole: 'dev' }),
    });
    assert.equal(bindFirstRes.status, 201);
    const emptyProjChannel = groupRepository.getChannelById('project:local:proj-empty');
    assert.ok(emptyProjChannel);
    assert.ok(emptyProjChannel.participants.some((p) => p.agentId === 'fe-dev'));
    const emptyMsgs = groupRepository.listMessages({ channelId: 'project:local:proj-empty' }).messages;
    assert.ok(emptyMsgs.some((m) => m.senderType === 'system' && m.content.includes('已将 小火龙前端 加入项目群')));

    // 4. Binding a new member into existing `proj-auto` (same service path as MCP `bind_project_member`) adds participant, broadcasts channel update, and posts join notice.
    wsFrames.length = 0;
    await tasksService.bindTaskMember('proj-auto', { agentId: 'fe-dev', memberRole: 'dev' });
    const afterJoin = groupRepository.getChannelById('project:local:proj-auto')!;
    assert.equal(afterJoin.participants.length, 3);
    assert.ok(afterJoin.participants.some((p) => p.agentId === 'fe-dev'));
    assert.ok(wsFrames.some((f) => f.type === 'group_chat.channel'));
    assert.equal(wsFrames.some((f) => f.type === 'group_chat.notification'), false);
    const msgsAfterJoin = groupRepository.listMessages({ channelId: 'project:local:proj-auto' }).messages;
    assert.ok(msgsAfterJoin.some((m) => m.senderType === 'system' && m.content.includes('已将 小火龙前端 加入项目群')));

    // Post a real chat message so we can prove kicking/closing preserves history.
    await groupService.sendMessage({
      channelId: 'project:local:proj-auto',
      senderType: 'user',
      content: '历史聊天记录必须完整保留',
    });

    // 5. Unbinding/kicking `fe-dev` via REST `DELETE /api/tasks/:id/members/:agentId` removes them from participants, posts leave notice, and keeps message history.
    wsFrames.length = 0;
    const unbindRes = await fetch(`${server.baseUrl}/api/tasks/proj-auto/members/fe-dev`, { method: 'DELETE' });
    assert.equal(unbindRes.status, 200);
    const afterKick = groupRepository.getChannelById('project:local:proj-auto')!;
    assert.equal(afterKick.participants.some((p) => p.agentId === 'fe-dev'), false);
    assert.equal(afterKick.participants.length, 2);
    assert.ok(wsFrames.some((f) => f.type === 'group_chat.channel'));
    const msgsAfterKick = groupRepository.listMessages({ channelId: 'project:local:proj-auto' }).messages;
    assert.ok(msgsAfterKick.some((m) => m.content === '历史聊天记录必须完整保留'));
    assert.ok(msgsAfterKick.some((m) => m.senderType === 'system' && m.content.includes('已将 小火龙前端 移出项目群')));

    // 6. Closing project (`POST /api/tasks/:id/close`) removes remaining members from participants and preserves history.
    const closeRes = await fetch(`${server.baseUrl}/api/tasks/proj-auto/close`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'archive_only' }),
    });
    assert.equal(closeRes.status, 200);
    const afterClose = groupRepository.getChannelById('project:local:proj-auto')!;
    assert.equal(afterClose.participants.length, 1);
    assert.equal(afterClose.participants[0].key, 'user:local');
    const msgsAfterClose = groupRepository.listMessages({ channelId: 'project:local:proj-auto' }).messages;
    assert.ok(msgsAfterClose.some((m) => m.content === '历史聊天记录必须完整保留'));
    assert.ok(msgsAfterClose.some((m) => m.senderType === 'system' && m.content.includes('结项归档')));

    // 7. Startup backfill (`backfillActiveProjectGroupChats`): creates missing groups for pre-existing active projects silently & idempotently.
    // Simulate legacy DB rows created directly before auto-lifecycle existed.
    const nowIso = new Date().toISOString();
    tasksRepository.createTask({
      id: 'proj-legacy-active',
      nodeId: 'local',
      title: '存量活跃项目',
      status: 'in_progress',
      priority: 'medium',
      taskDir: path.join(root, 'tasks', 'proj-legacy-active'),
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    agentsRepository.bindProjectMember({
      projectNodeId: 'local',
      projectId: 'proj-legacy-active',
      agentId: 'qa-dev',
      agentNodeId: 'local',
      memberRole: 'qa',
    });
    tasksRepository.createTask({
      id: 'proj-legacy-archived',
      nodeId: 'local',
      title: '存量已归档项目',
      status: 'archived',
      priority: 'low',
      taskDir: path.join(root, 'tasks', 'proj-legacy-archived'),
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    agentsRepository.bindProjectMember({
      projectNodeId: 'local',
      projectId: 'proj-legacy-archived',
      agentId: 'qa-dev',
      agentNodeId: 'local',
      memberRole: 'qa',
    });

    const firstBackfill = await tasksService.backfillActiveProjectGroupChats();
    assert.ok(firstBackfill.createdChannels.includes('project:local:proj-legacy-active'));
    assert.equal(groupRepository.getChannelById('project:local:proj-legacy-archived'), null);
    assert.equal(groupRepository.getChannelById('project:local:_friday'), null);
    const legacyChannel = groupRepository.getChannelById('project:local:proj-legacy-active')!;
    assert.ok(legacyChannel.participants.some((p) => p.agentId === 'qa-dev'));
    // Backfill MUST be completely silent (zero spam messages).
    assert.equal(groupRepository.listMessages({ channelId: 'project:local:proj-legacy-active' }).messages.length, 0);

    // Second run is 100% idempotent (zero newly created channels).
    const secondBackfill = await tasksService.backfillActiveProjectGroupChats();
    assert.deepEqual(secondBackfill.createdChannels, []);
  } finally {
    await server.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Custom avatars: PATCH /api/tasks/:id & PATCH /api/group/channels/:channelId/avatar bidirectional sync, and PATCH /api/agents/:id avatarPokemonId propagation to chat members & channels', async () => {
  const root = createTempWorkbench();
  const { db, repository: tasksRepository, agentsRepository } = createMemoryTasksRepo();
  db.exec(GROUP_CHANNELS_TABLE_SCHEMA_SQL);
  db.exec(GROUP_MESSAGES_TABLE_SCHEMA_SQL);
  db.exec(GROUP_CURSORS_TABLE_SCHEMA_SQL);

  const groupRepository = createGroupChatRepository(() => db);
  const wsFrames: Array<Record<string, unknown>> = [];

  let groupServiceRef: ReturnType<typeof createGroupChatService> | null = null;
  const tasksService = createTasksService({
    workbenchRoot: root,
    repository: tasksRepository,
    agentsRepository,
    broadcast: () => undefined,
    ensureWorkbenchProject: () => 'proj-root',
    resolveRepoProjectId: () => null,
    listAllPtySnapshots: () => [],
    getEnsureProjectGroupChannel: () => (input) => groupServiceRef!.ensureProjectGroupChannel(input),
    getSyncProjectGroupChannel: () => (input) => groupServiceRef!.syncProjectGroupChannel(input),
  });
  const groupService = createGroupChatService({
    repository: groupRepository,
    agentsRepository,
    tasksService,
    getNodeName: () => 'Mac-Test',
    listTaskPtySnapshots: () => [],
    listAllPtySnapshots: () => [],
  });
  groupServiceRef = groupService;
  groupService.attachWebSocketClient({
    readyState: 1,
    send: (payload: string) => {
      wsFrames.push(JSON.parse(payload) as Record<string, unknown>);
    },
  });

  const agentsService = createAgentsService({
    workbenchRoot: root,
    agentsRepository,
    tasksRepository,
    broadcast: () => undefined,
    listAllPtySnapshots: () => [],
    getOnAgentUpdated: () => (updated) => {
      groupService.syncAgentAvatarInChannels({
        agentId: updated.id,
        agentNodeId: updated.nodeId,
        sessionId: updated.sessionId,
        avatarPokemonId: updated.avatarPokemonId,
        name: updated.name,
      });
    },
  });

  // Mount `/api/tasks`, `/api/agents`, and `/api/group` on a single test Express server.
  const app = express();
  app.use(express.json());
  app.use(
    '/api/tasks',
    createTasksRouter(tasksService, {
      getEnsureProjectGroupChannel: () => (input) => groupService.ensureProjectGroupChannel(input),
    }),
  );
  app.use('/api/agents', createAgentsRouter(agentsService));
  app.patch('/api/group/channels/:channelId/avatar', async (req, res, next) => {
    try {
      const result = await groupService.updateProjectChannelAvatar(
        String(req.params.channelId),
        (req.body as Record<string, unknown>)?.avatar,
      );
      res.json(result);
    } catch (error) {
      if (error && typeof error === 'object' && 'statusCode' in error) {
        const appErr = error as { statusCode: number; code?: string; message: string };
        res.status(appErr.statusCode).json({ success: false, error: { code: appErr.code, message: appErr.message } });
        return;
      }
      next(error);
    }
  });
  const httpServer = http.createServer(app);
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const address = httpServer.address();
  const baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;

  try {
    agentsRepository.createAgent({
      id: 'fe-avatar',
      name: '小火龙前端',
      role: '工程全栈',
      provider: 'claude',
      sessionId: 'sess-fe-avatar',
      avatarPokemonId: 4,
      workspaceDir: path.join(root, 'agents', 'fe-avatar'),
      launchCwd: path.join(root, 'agents', 'fe-avatar'),
    });

    await tasksService.createTask({
      id: 'proj-avatar',
      title: '头像定制项目',
      avatar: 'ball:master',
      sessions: [{ provider: 'claude', id: 'sess-fe-avatar', label: '小火龙前端' }],
      members: [{ agentId: 'fe-avatar', memberRole: 'dev' }],
    });

    // 1. Auto-created project group carries project's initial `avatar` and member's `avatarPokemonId`.
    const initialChannel = groupService.listChannels().channels.find((ch) => ch.id === 'project:local:proj-avatar');
    assert.ok(initialChannel);
    assert.equal(initialChannel.avatar, 'ball:master');
    assert.equal(
      initialChannel.participants.find((p) => p.agentId === 'fe-avatar')?.avatarPokemonId,
      4,
    );

    // 2. `PATCH /api/tasks/:id` validates avatar format (400 on invalid) and syncs valid avatar to `group_channels.avatar`.
    for (const invalidAvatar of ['pokemon:0', 'pokemon:1026', 'ball:invalid', 'http://evil', 123]) {
      const badRes = await fetch(`${baseUrl}/api/tasks/proj-avatar`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avatar: invalidAvatar }),
      });
      assert.equal(badRes.status, 400);
    }

    wsFrames.length = 0;
    const patchTaskRes = await fetch(`${baseUrl}/api/tasks/proj-avatar`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ avatar: 'pokemon:25' }),
    });
    assert.equal(patchTaskRes.status, 200);
    const patchTaskJson = (await patchTaskRes.json()) as { task: { avatar: string | null } };
    assert.equal(patchTaskJson.task.avatar, 'pokemon:25');
    assert.equal(groupRepository.getChannelById('project:local:proj-avatar')?.avatar, 'pokemon:25');
    assert.ok(wsFrames.some((f) => f.type === 'group_chat.channel'));

    // 3. `PATCH /api/group/channels/:channelId/avatar` rejects non-project channels (400) and invalid formats (400),
    //    and bidirectionally syncs valid avatar to BOTH `group_channels.avatar` and `workbench_tasks.avatar`.
    const badChannelRes = await fetch(`${baseUrl}/api/group/channels/group/avatar`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ avatar: 'ball:ultra' }),
    });
    assert.equal(badChannelRes.status, 400);

    const badFormatRes = await fetch(`${baseUrl}/api/group/channels/${encodeURIComponent('project:local:proj-avatar')}/avatar`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ avatar: 'pokemon:9999' }),
    });
    assert.equal(badFormatRes.status, 400);

    wsFrames.length = 0;
    const patchChannelRes = await fetch(`${baseUrl}/api/group/channels/${encodeURIComponent('project:local:proj-avatar')}/avatar`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ avatar: 'ball:premier' }),
    });
    assert.equal(patchChannelRes.status, 200);
    const patchChannelJson = (await patchChannelRes.json()) as { channel: { avatar: string | null } };
    assert.equal(patchChannelJson.channel.avatar, 'ball:premier');
    assert.equal((await tasksService.readTask('proj-avatar'))?.avatar, 'ball:premier');
    assert.ok(wsFrames.some((f) => f.type === 'group_chat.channel'));

    // 3b. Kanto Gym Badges (`badge:*`) and Main Group League Emblem (`badge:league`) are also accepted and bidirectionally synced.
    for (const validBadge of [
      'badge:boulder',
      'badge:cascade',
      'badge:thunder',
      'badge:rainbow',
      'badge:soul',
      'badge:marsh',
      'badge:volcano',
      'badge:earth',
      'badge:league',
    ]) {
      const badgeRes = await fetch(`${baseUrl}/api/tasks/proj-avatar`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avatar: validBadge }),
      });
      assert.equal(badgeRes.status, 200, `expected ${validBadge} to be accepted`);
      assert.equal(groupRepository.getChannelById('project:local:proj-avatar')?.avatar, validBadge);
    }

    // Resetting to null also syncs bidirectionally.
    const resetRes = await fetch(`${baseUrl}/api/group/channels/${encodeURIComponent('project:local:proj-avatar')}/avatar`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ avatar: null }),
    });
    assert.equal(resetRes.status, 200);
    assert.equal(groupRepository.getChannelById('project:local:proj-avatar')?.avatar, null);
    assert.equal((await tasksService.readTask('proj-avatar'))?.avatar, null);

    // 4. Create a DM channel with `fe-avatar` -> participant carries `avatarPokemonId: 4`, and `listMembers()` includes it.
    const dmCreated = await groupService.ensureDmChannel({
      toTaskId: 'proj-avatar',
      toSessionId: 'sess-fe-avatar',
    });
    assert.equal(
      dmCreated.channel.participants.find((p) => p.sessionId === 'sess-fe-avatar')?.avatarPokemonId,
      4,
    );
    const membersBefore = await groupService.listMembers({ scope: 'local' });
    assert.equal(
      membersBefore.members.find((m) => m.sessionId === 'sess-fe-avatar')?.avatarPokemonId,
      4,
    );

    // 5. `PATCH /api/agents/:id { avatarPokemonId: 94 }` propagates in real time to BOTH project group & DM participants + broadcasts WS update + reflects in `listMembers()`.
    wsFrames.length = 0;
    const patchAgentRes = await fetch(`${baseUrl}/api/agents/fe-avatar`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ avatarPokemonId: 94 }),
    });
    assert.equal(patchAgentRes.status, 200);

    const channelsAfterAgentUpdate = groupService.listChannels().channels;
    const updatedProjChannel = channelsAfterAgentUpdate.find((ch) => ch.id === 'project:local:proj-avatar');
    const updatedDmChannel = channelsAfterAgentUpdate.find((ch) => ch.id === dmCreated.channel.id);
    assert.equal(updatedProjChannel?.participants.find((p) => p.agentId === 'fe-avatar')?.avatarPokemonId, 94);
    assert.equal(updatedDmChannel?.participants.find((p) => p.sessionId === 'sess-fe-avatar')?.avatarPokemonId, 94);
    assert.ok(wsFrames.filter((f) => f.type === 'group_chat.channel').length >= 2);

    const membersAfter = await groupService.listMembers({ scope: 'local' });
    assert.equal(
      membersAfter.members.find((m) => m.sessionId === 'sess-fe-avatar')?.avatarPokemonId,
      94,
    );

    // 6. Backfill preserves project custom `avatar` when creating missing project group channels.
    const nowIso = new Date().toISOString();
    tasksRepository.createTask({
      id: 'proj-backfill-avatar',
      nodeId: 'local',
      title: '回填带头像项目',
      status: 'in_progress',
      priority: 'medium',
      avatar: 'ball:great',
      taskDir: path.join(root, 'tasks', 'proj-backfill-avatar'),
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    agentsRepository.bindProjectMember({
      projectNodeId: 'local',
      projectId: 'proj-backfill-avatar',
      agentId: 'fe-avatar',
      agentNodeId: 'local',
      memberRole: 'dev',
    });
    const backfillRes = await tasksService.backfillActiveProjectGroupChats();
    assert.ok(backfillRes.createdChannels.includes('project:local:proj-backfill-avatar'));
    assert.equal(groupRepository.getChannelById('project:local:proj-backfill-avatar')?.avatar, 'ball:great');
  } finally {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('bindTaskMember triggers onProjectMemberNewlyBound ONLY for newly bound active top-level projects (skips PM re-bind & subtasks)', async () => {
  const root = createTempWorkbench();
  const { db, repository: tasksRepository, agentsRepository } = createMemoryTasksRepo();
  const onboardingCalls: Array<{
    projectId: string;
    projectTitle: string;
    projectDir: string;
    repos: string[];
    projectChannelId: string;
    agentId: string;
    agentNodeId: string;
    memberRole: string;
  }> = [];

  const tasksService = createTasksService({
    workbenchRoot: root,
    repository: tasksRepository,
    agentsRepository,
    broadcast: () => undefined,
    ensureWorkbenchProject: () => 'proj-root',
    resolveRepoProjectId: () => null,
    listAllPtySnapshots: () => [],
    getOnProjectMemberNewlyBound: () => (payload) => {
      onboardingCalls.push(payload);
    },
  });

  try {
    agentsRepository.createAgent({
      id: 'adas-pm',
      name: 'ADAS PM',
      role: '项目经理',
      provider: 'claude',
      workspaceDir: path.join(root, 'agents', 'adas-pm'),
      launchCwd: path.join(root, 'agents', 'adas-pm'),
    });

    const project = await tasksService.createTask({
      id: 'proj-onboard',
      title: 'ADAS 入组测试项目',
      repos: ['adas-core'],
    });
    const subtask = await tasksService.createTask({
      id: 'sub-onboard',
      title: '子任务',
      parentId: project.id,
    });

    // 1. Newly binding `adas-pm` to top-level project fires `onProjectMemberNewlyBound` ONCE.
    await tasksService.bindTaskMember(project.id, { agentId: 'adas-pm', memberRole: 'member' });
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(onboardingCalls.length, 1);
    assert.equal(onboardingCalls[0].projectId, 'proj-onboard');
    assert.equal(onboardingCalls[0].projectTitle, 'ADAS 入组测试项目');
    assert.equal(onboardingCalls[0].projectChannelId, 'project:local:proj-onboard');
    assert.equal(onboardingCalls[0].agentId, 'adas-pm');
    assert.deepEqual(onboardingCalls[0].repos, ['adas-core']);

    // 2. Re-binding the already-active `adas-pm` to promote to `pm` (`wasAlreadyActive === true`) MUST NOT re-trigger onboarding!
    await tasksService.bindTaskMember(project.id, { agentId: 'adas-pm', memberRole: 'pm' });
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(onboardingCalls.length, 1);

    // 3. Binding a member to a subtask MUST NOT trigger project onboarding!
    await tasksService.bindTaskMember(subtask.id, { agentId: 'adas-pm', memberRole: 'member' });
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(onboardingCalls.length, 1);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
