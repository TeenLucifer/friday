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
import { createGroupChatService } from '@/modules/group-chat/index.js';
import { createSyncRepository, createSyncService } from '@/modules/sync/index.js';
import { createTasksRouter } from '@/modules/tasks/tasks.routes.js';
import {
  buildFridayAgentsTemplate,
  buildTaskAgentsTemplate,
  createTasksService,
  ensureFridayBootstrap,
  normalizeProjectAvatar,
  normalizeRepos,
  type OnProjectMemberUnboundPayload,
} from '@/modules/tasks/tasks.service.js';

function createMemoryTasksRepo() {
  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);
  db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
  db.exec(SYNC_V3_TABLES_SCHEMA_SQL);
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

    // Update status, toggle checklist item, attach artifact (`sessions` is always empty; agents own sessions).
    const updated = await service.updateTask('agent-kanban', { status: 'done', repos: ['claudecodeui', 'app-core'] });
    const firstItemId = created.checklistItems![0].id;
    const toggled = await service.updateChecklistItem('agent-kanban', firstItemId, { done: true });
    const attached = await service.addArtifact('agent-kanban', {
      path: 'tasks/agent-kanban/sandbox/report.md',
      label: '压测报告',
    });

    assert.equal(updated.status, 'done');
    assert.deepEqual(updated.repos, ['claudecodeui', 'app-core']);
    assert.deepEqual(updated.sessions, []);
    assert.equal(toggled.task.checklist.done, 1);
    assert.equal(toggled.task.checklist.total, 2);
    assert.equal(attached.task.artifacts?.length, 1);
    assert.equal(attached.task.artifacts?.[0].label, '压测报告');

    const payload = await service.listTasksPayload();
    assert.equal(payload.workbenchProjectId, 'proj-wb');
    assert.equal(payload.tasks.length, 1);
    assert.deepEqual(payload.availableRepos.map((repo) => repo.name), ['app-core', 'claudecodeui']);
    assert.ok(broadcasts.length >= 4);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('shared project memory uses the approved header and preserves existing bytes across startup, list and detail', async () => {
  const root = createTempWorkbench();
  const { db, repository, agentsRepository } = createMemoryTasksRepo();
  const service = createTasksService({ workbenchRoot: root, repository, agentsRepository, broadcast: () => undefined });
  const expected = [
    '# 项目经验与共用记忆',
    '',
    '> **记录规则（全员可读写）**',
    '> - **写什么**：测试/部署环境入口、架构与产品红线、踩过的真实大坑与避坑做法。',
    '> - **不写什么**：不记开发流水账和一次性进度汇报，严禁写入明文密码 / API Key / Token。',
    '> - **怎么写**：在下方按主题直接补充或修正，条目前标日期与署名（如 `[12-13 水箭龟]`）；发现旧条目过时直接更新或删除，保持文档精简。',
    '',
  ].join('\n');
  try {
    const project = await service.createTask({ id: 'shared', title: '项目' });
    const memory = path.join(project.taskDir, 'memory.md');
    assert.equal(fs.readFileSync(memory, 'utf8'), expected);
    assert.deepEqual(project.files.map((file) => file.path), [memory]);

    fs.unlinkSync(memory);
    await service.createTask({ id: 'child', title: '子任务', parentId: project.id });
    assert.equal(fs.existsSync(memory), false);
    assert.equal(fs.existsSync(path.join(root, 'tasks', 'child')), false);
    const reads = await Promise.all(Array.from({ length: 8 }, () => service.readTask(project.id)));
    for (const read of reads) assert.deepEqual(read?.files.map((file) => file.path), [memory]);
    assert.equal(fs.readFileSync(memory, 'utf8'), expected);
    fs.unlinkSync(memory);
    await service.listTasksPayload();
    assert.equal(fs.readFileSync(memory, 'utf8'), expected);

    const promoted = await service.updateTask('child', { parentId: null });
    assert.equal(fs.readFileSync(path.join(root, 'tasks', 'child', 'memory.md'), 'utf8'), expected);
    assert.notEqual(promoted.taskDir, project.taskDir);

    for (const original of [Buffer.alloc(0), Buffer.from('\uFEFF# 保留原样\r\n自定义内容，末行无换行')]) {
      fs.writeFileSync(memory, original);
      const before = fs.statSync(memory);
      await service.migrateLegacyTasksToDatabase();
      await service.listTasksPayload();
      await service.readTask(project.id);
      assert.deepEqual(fs.readFileSync(memory), original);
      assert.equal(fs.statSync(memory).mtimeMs, before.mtimeMs);
    }
    fs.unlinkSync(memory);
    await service.migrateLegacyTasksToDatabase();
    assert.equal(fs.readFileSync(memory, 'utf8'), expected);
    assert.equal(fs.existsSync(path.join(root, 'tasks', '_friday', 'memory.md')), false);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('project memory never follows a redirected folder, stored directory or file into an employee workspace', async () => {
  const root = createTempWorkbench();
  const { db, repository, agentsRepository } = createMemoryTasksRepo();
  const service = createTasksService({ workbenchRoot: root, repository, agentsRepository, broadcast: () => undefined });
  const personal = path.join(root, 'agents', 'employee');
  const secret = path.join(personal, 'memory.md');
  try {
    fs.mkdirSync(personal, { recursive: true });
    fs.symlinkSync(personal, path.join(root, 'tasks', 'redirected'), 'junction');
    await service.createTask({ id: 'redirected', title: '软链' });
    const project = await service.createTask({ id: 'stored', title: '旧路径' });
    repository.updateTask(project.id, { taskDir: personal }, service.nodeId);
    await service.migrateLegacyTasksToDatabase();
    await service.listTasksPayload();
    assert.equal(fs.existsSync(secret), false);

    fs.writeFileSync(secret, 'private');
    for (const id of ['redirected', 'stored']) {
      assert.deepEqual((await service.readTask(id))?.files, []);
    }
    if (process.platform !== 'win32') {
      const dir = path.join(root, 'tasks', 'linked-file');
      fs.mkdirSync(dir);
      fs.symlinkSync(secret, path.join(dir, 'memory.md'));
      const linked = await service.createTask({ id: 'linked-file', title: '文件软链' });
      assert.deepEqual(linked.files, []);
      assert.equal(fs.lstatSync(path.join(dir, 'memory.md')).isSymbolicLink(), true);
      assert.equal(fs.readFileSync(secret, 'utf8'), 'private');
    }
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
    assert.equal(fs.existsSync(path.join(parentDir, 'memory.md')), true);
    assert.equal(fs.existsSync(path.join(childDir, 'memory.md')), false);

    // Verify existing files untouched.
    assert.equal(fs.readFileSync(path.join(fridayDir, 'AGENTS.md'), 'utf8'), customFridayAgents);
    assert.equal(fs.readFileSync(path.join(parentDir, 'README.md'), 'utf8'), legacyReadme);
    assert.equal(fs.readFileSync(path.join(parentDir, 'sandbox', 'keep.txt'), 'utf8'), 'keep me\n');

    // Verify imported SQLite state (legacy `sessions` in task.yaml are ignored; workbench_task_sessions is retired).
    const parent = await service.readTask('legacy-parent');
    assert.ok(parent);
    assert.equal(parent.status, 'in_progress'); // backlog normalized
    assert.equal(parent.description, '平滑迁移所有历史任务与会话。');
    assert.deepEqual(parent.repos, ['claudecodeui']);
    assert.deepEqual(parent.sessions, []);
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

test('migrateLegacyTasksToDatabase backfills _friday repos/description from legacy _friday/task.yaml without writing workbench_task_sessions', async () => {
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
        'description: 本机总控调度中心',
        'repos:',
        '  - friday',
        'sessions:',
        '  - provider: agy',
        '    id: friday-high-1',
        '    label: high',
        '',
      ].join('\n'),
      'utf8',
    );

    // Bootstrap creates an empty `_friday` shell row in SQLite first.
    await service.ensureFridayBootstrap();
    const beforeMigration = await service.readTask('_friday');
    assert.ok(beforeMigration);
    assert.deepEqual(beforeMigration.sessions, []);

    // Legacy migration backfills repos/description from `_friday/task.yaml` and never writes `workbench_task_sessions`.
    const first = await service.migrateLegacyTasksToDatabase();
    assert.ok(first.importedTaskIds.includes('_friday'));

    const afterMigration = await service.readTask('_friday');
    assert.ok(afterMigration);
    assert.deepEqual(afterMigration.repos, ['friday']);
    assert.equal(afterMigration.description, '本机总控调度中心');
    assert.deepEqual(afterMigration.sessions, []);
    const legacyRowCount = (db.prepare('SELECT COUNT(*) AS cnt FROM workbench_task_sessions').get() as { cnt: number }).cnt;
    assert.equal(legacyRowCount, 0);

    // Subsequent migration runs are pure idempotent no-ops.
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
    assert.ok(darwinAgents.includes('FRIDAY_SERVER_URL=http://127.0.0.1:4123'));
    assert.ok(darwinAgents.includes('friday task'));
    assert.ok(darwinAgents.includes('friday chat send'));
    assert.ok(darwinAgents.includes('friday-cli'));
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
    assert.ok(taskAgents.includes('friday chat send'));
    assert.ok(taskAgents.includes('friday task'));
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
      '/Users/dev/workbench/claudecodeui',
      '///Users/dev/Projects/foo///',
      '/Users/dev/Projects/foo/',
      'D:\\Projects\\win-repo\\',
      '~/Projects/home-repo/',
      'claudecodeui/',
      '/',
      '///',
      '../escape',
      '/Users/dev/../secret',
      '   ',
    ]),
    [
      '/Users/dev/workbench/claudecodeui',
      '/Users/dev/Projects/foo',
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
      isCoordinator: true,
      provider: 'agy',
      sessionId: 'f-high-sid',
      avatarPokemonId: 493,
      workspaceDir: path.join(root, 'agents', 'friday-high'),
      launchCwd: path.join(root, 'tasks', '_friday'),
    });
    agentsRepository.createAgent({
      id: 'be-dev',
      name: '后端研发',
      isCoordinator: false,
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

test('POST /api/tasks/:taskId/group-chat creates and reuses global immutable project:<uuid> channel while syncing active members', async () => {
  const root = createTempWorkbench();
  const { db, repository, agentsRepository } = createMemoryTasksRepo();
  db.exec(GROUP_CHANNELS_TABLE_SCHEMA_SQL);
  db.exec(GROUP_MESSAGES_TABLE_SCHEMA_SQL);
  db.exec(GROUP_CURSORS_TABLE_SCHEMA_SQL);

  const groupRepo = createGroupChatRepository(() => db);
  const groupService = createGroupChatService({
    repository: groupRepo,
    agentsRepository,
    getNodeName: () => 'Mac-Hub',
  });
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
      isCoordinator: true,
      provider: 'agy',
      sessionId: 'f-high-sid',
      avatarPokemonId: 493,
      workspaceDir: path.join(root, 'agents', 'friday-high'),
      launchCwd: path.join(root, 'tasks', '_friday'),
    });
    agentsRepository.createAgent({
      id: 'be-dev',
      name: '后端研发',
      isCoordinator: false,
      provider: 'agy',
      sessionId: 'be-sid',
      avatarPokemonId: 258,
      workspaceDir: path.join(root, 'agents', 'be-dev'),
      launchCwd: path.join(root, 'agents', 'be-dev'),
    });
    agentsRepository.createAgent({
      id: 'fe-dev',
      name: '前端研发',
      isCoordinator: false,
      provider: 'codex',
      sessionId: 'fe-sid',
      avatarPokemonId: 131,
      workspaceDir: path.join(root, 'agents', 'fe-dev'),
      launchCwd: path.join(root, 'agents', 'fe-dev'),
    });

    await tasksService.createTask({
      id: '_friday',
      title: '星期五',
    });
    await tasksService.createTask({
      id: 'proj-room',
      title: '自动驾驶重构',
      members: [
        { agentId: 'friday-high', memberRole: 'pm' },
        { agentId: 'be-dev', memberRole: 'dev' },
      ],
    });

    // 1. First POST creates global immutable `project:<uuid>` (kind='group', title='自动驾驶重构 · 项目群') with user + pm + dev.
    const firstRes = await fetch(`${server.baseUrl}/api/tasks/proj-room/group-chat`, { method: 'POST' });
    assert.equal(firstRes.status, 201);
    const firstJson = (await firstRes.json()) as {
      ok: boolean;
      created: boolean;
      channel: {
        id: string;
        kind: string;
        title: string;
        projectNodeId?: string | null;
        projectId?: string | null;
        participants: Array<{ key: string; agentId?: string; memberRole?: string; taskId?: string }>;
      };
    };
    assert.equal(firstJson.ok, true);
    assert.equal(firstJson.created, true);
    assert.match(firstJson.channel.id, /^project:[0-9a-f-]{36}$/i);
    assert.equal(firstJson.channel.projectNodeId, 'node-self');
    assert.equal(firstJson.channel.projectId, 'proj-room');
    assert.equal(firstJson.channel.kind, 'group');
    assert.equal(firstJson.channel.title, '自动驾驶重构 · 项目群');
    assert.equal(firstJson.channel.participants.length, 3);
    assert.ok(firstJson.channel.participants.some((p) => p.key === 'user:global'));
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
    assert.equal(secondJson.channel.id, firstJson.channel.id);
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
  db.exec(GROUP_CHANNELS_TABLE_SCHEMA_SQL);
  db.exec(GROUP_MESSAGES_TABLE_SCHEMA_SQL);
  db.exec(GROUP_CURSORS_TABLE_SCHEMA_SQL);
  const groupRepository = createGroupChatRepository(() => db);
  const groupService = createGroupChatService({
    repository: groupRepository,
    agentsRepository,
    getNodeName: () => 'Mac-Test',
  });

  const wsFrames: Array<Record<string, unknown>> = [];
  groupService.handleWebSocketConnection({
    readyState: 1,
    send: (payload: string) => {
      wsFrames.push(JSON.parse(payload) as Record<string, unknown>);
    },
    on: () => undefined,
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
      isCoordinator: true,
      provider: 'agy',
      sessionId: 'f-high-sid',
      avatarPokemonId: 493,
      workspaceDir: path.join(root, 'agents', 'friday-high'),
      launchCwd: path.join(root, 'tasks', '_friday'),
    });
    agentsRepository.createAgent({
      id: 'fe-dev',
      name: '小火龙前端',
      isCoordinator: false,
      provider: 'claude',
      sessionId: 'fe-sid',
      avatarPokemonId: 4,
      workspaceDir: path.join(root, 'agents', 'fe-dev'),
      launchCwd: path.join(root, 'agents', 'fe-dev'),
    });
    agentsRepository.createAgent({
      id: 'qa-dev',
      name: '杰尼龟验收',
      isCoordinator: false,
      provider: 'codex',
      sessionId: 'qa-sid',
      avatarPokemonId: 7,
      workspaceDir: path.join(root, 'agents', 'qa-dev'),
      launchCwd: path.join(root, 'agents', 'qa-dev'),
    });

    await tasksService.createTask({
      id: '_friday',
      title: '星期五',
    });

    // 1. Creating a top-level project WITH initial members auto-creates a global immutable `project:<uuid>` + quiet system notice (no notification/unread).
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

    const autoChannel = groupRepository.findProjectChannel('node-self', 'proj-auto');
    assert.ok(autoChannel);
    assert.match(autoChannel.id, /^project:[0-9a-f-]{36}$/i);
    assert.equal(autoChannel.projectNodeId, 'node-self');
    assert.equal(autoChannel.projectId, 'proj-auto');
    assert.equal(autoChannel.title, '自动建群项目 · 项目群');
    assert.equal(autoChannel.participants.length, 2);
    assert.ok(autoChannel.participants.some((p) => p.agentId === 'friday-high' && p.memberRole === 'pm'));
    const initialMsgs = groupRepository.listMessages({ channelId: autoChannel.id }).messages;
    assert.equal(initialMsgs.length, 1);
    assert.equal(initialMsgs[0].senderType, 'system');
    assert.equal(initialMsgs[0].needsUserAttention, false);
    assert.equal(wsFrames.some((frame) => frame.type === 'group_chat.notification'), false);
    assert.equal(groupService.getUserUnreadCount(), 0);

    // 2. Creating a subtask or a memberless project does NOT create a project group yet.
    await tasksService.createTask({ id: 'sub-no-group', title: '子任务不建群', parentId: 'proj-auto' });
    await tasksService.createTask({ id: 'proj-empty', title: '空成员项目' });
    assert.equal(groupRepository.findProjectChannel('node-self', 'sub-no-group'), null);
    assert.equal(groupRepository.findProjectChannel('node-self', 'proj-empty'), null);

    // 3. Binding first member to `proj-empty` via REST auto-creates its project group and posts join notice.
    const bindFirstRes = await fetch(`${server.baseUrl}/api/tasks/proj-empty/members`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'fe-dev', memberRole: 'dev' }),
    });
    assert.equal(bindFirstRes.status, 201);
    const emptyProjChannel = groupRepository.findProjectChannel('node-self', 'proj-empty');
    assert.ok(emptyProjChannel);
    assert.ok(emptyProjChannel.participants.some((p) => p.agentId === 'fe-dev'));
    const emptyMsgs = groupRepository.listMessages({ channelId: emptyProjChannel.id }).messages;
    assert.ok(emptyMsgs.some((m) => m.senderType === 'system' && m.content.includes('已将 小火龙前端 加入项目群')));

    // 4. Binding a new member into existing `proj-auto` (same service path as MCP `bind_project_member`) adds participant, broadcasts channel update, and posts join notice.
    wsFrames.length = 0;
    await tasksService.bindTaskMember('proj-auto', { agentId: 'fe-dev', memberRole: 'dev' });
    const afterJoin = groupRepository.getChannelById(autoChannel.id)!;
    assert.equal(afterJoin.participants.length, 3);
    assert.ok(afterJoin.participants.some((p) => p.agentId === 'fe-dev'));
    assert.ok(wsFrames.some((f) => f.type === 'group_chat.channel'));
    assert.equal(wsFrames.some((f) => f.type === 'group_chat.notification'), false);
    const msgsAfterJoin = groupRepository.listMessages({ channelId: autoChannel.id }).messages;
    assert.ok(msgsAfterJoin.some((m) => m.senderType === 'system' && m.content.includes('已将 小火龙前端 加入项目群')));

    // Post a real chat message so we can prove kicking/closing preserves history.
    await groupService.sendMessage({
      channelId: autoChannel.id,
      senderType: 'user',
      content: '历史聊天记录必须完整保留',
    });

    // 5. Unbinding/kicking `fe-dev` via REST `DELETE /api/tasks/:id/members/:agentId` removes them from participants, posts leave notice, and keeps message history.
    wsFrames.length = 0;
    const unbindRes = await fetch(`${server.baseUrl}/api/tasks/proj-auto/members/fe-dev`, { method: 'DELETE' });
    assert.equal(unbindRes.status, 200);
    const afterKick = groupRepository.getChannelById(autoChannel.id)!;
    assert.equal(afterKick.participants.some((p) => p.agentId === 'fe-dev'), false);
    assert.equal(afterKick.participants.length, 2);
    assert.ok(wsFrames.some((f) => f.type === 'group_chat.channel'));
    const msgsAfterKick = groupRepository.listMessages({ channelId: autoChannel.id }).messages;
    assert.ok(msgsAfterKick.some((m) => m.content === '历史聊天记录必须完整保留'));
    assert.ok(msgsAfterKick.some((m) => m.senderType === 'system' && m.content.includes('已将 小火龙前端 移出项目群')));

    // 6. Closing project (`POST /api/tasks/:id/close`) removes remaining members from participants and preserves history.
    const closeRes = await fetch(`${server.baseUrl}/api/tasks/proj-auto/close`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'archive_only' }),
    });
    assert.equal(closeRes.status, 200);
    const afterClose = groupRepository.getChannelById(autoChannel.id)!;
    assert.equal(afterClose.participants.length, 1);
    assert.equal(afterClose.participants[0].key, 'user:global');
    const msgsAfterClose = groupRepository.listMessages({ channelId: autoChannel.id }).messages;
    assert.ok(msgsAfterClose.some((m) => m.content === '历史聊天记录必须完整保留'));
    assert.ok(msgsAfterClose.some((m) => m.senderType === 'system' && m.content.includes('结项归档')));

    // 7. Startup backfill (`backfillActiveProjectGroupChats`): creates missing groups for pre-existing active projects silently & idempotently.
    // Simulate legacy DB rows created directly before auto-lifecycle existed.
    const nowIso = new Date().toISOString();
    tasksRepository.createTask({
      id: 'proj-legacy-active',
      title: '存量活跃项目',
      status: 'in_progress',
      priority: 'medium',
      taskDir: path.join(root, 'tasks', 'proj-legacy-active'),
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    agentsRepository.bindProjectMember({
      projectId: 'proj-legacy-active',
      agentId: 'qa-dev',
      memberRole: 'qa',
    });
    tasksRepository.createTask({
      id: 'proj-legacy-archived',
      title: '存量已归档项目',
      status: 'archived',
      priority: 'low',
      taskDir: path.join(root, 'tasks', 'proj-legacy-archived'),
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    agentsRepository.bindProjectMember({
      projectId: 'proj-legacy-archived',
      agentId: 'qa-dev',
      memberRole: 'qa',
    });

    const firstBackfill = await tasksService.backfillActiveProjectGroupChats();
    const legacyChannel = groupRepository.findProjectChannel('node-self', 'proj-legacy-active');
    assert.ok(legacyChannel);
    assert.ok(firstBackfill.createdChannels.includes(legacyChannel.id));
    assert.equal(groupRepository.findProjectChannel('node-self', 'proj-legacy-archived'), null);
    assert.equal(groupRepository.findProjectChannel('node-self', '_friday'), null);
    assert.ok(legacyChannel.participants.some((p) => p.agentId === 'qa-dev'));
    // Backfill MUST be completely silent (zero spam messages).
    assert.equal(groupRepository.listMessages({ channelId: legacyChannel.id }).messages.length, 0);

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
  groupService.handleWebSocketConnection({
    readyState: 1,
    send: (payload: string) => {
      wsFrames.push(JSON.parse(payload) as Record<string, unknown>);
    },
    on: () => undefined,
  });

  const agentsService = createAgentsService({
    workbenchRoot: root,
    agentsRepository,
    tasksRepository,
    broadcast: () => undefined,
    listAllPtySnapshots: () => [],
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
      isCoordinator: false,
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
      members: [{ agentId: 'fe-avatar', memberRole: 'dev' }],
    });

    // 1. Auto-created project group carries project's initial `avatar` and member's `avatarPokemonId`.
    const initialChannel = groupService
      .listChannels()
      .channels.find((ch) => ch.projectNodeId === 'node-self' && ch.projectId === 'proj-avatar');
    assert.ok(initialChannel);
    const projAvatarChannelId = initialChannel.id;
    assert.match(projAvatarChannelId, /^project:[0-9a-f-]{36}$/i);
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
    assert.equal(groupRepository.getChannelById(projAvatarChannelId)?.avatar, 'pokemon:25');
    assert.ok(wsFrames.some((f) => f.type === 'group_chat.channel'));

    // 3. `PATCH /api/group/channels/:channelId/avatar` rejects DM channels (400) and invalid formats (400),
    //    supports main group (`group`) custom/reset avatars, and bidirectionally syncs project group avatars.
    const badChannelRes = await fetch(`${baseUrl}/api/group/channels/${encodeURIComponent('dm:local:proj-avatar')}/avatar`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ avatar: 'ball:ultra' }),
    });
    assert.equal(badChannelRes.status, 400);

    const mainGroupCustomRes = await fetch(`${baseUrl}/api/group/channels/group/avatar`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ avatar: 'pokemon:25' }),
    });
    assert.equal(mainGroupCustomRes.status, 200);
    assert.equal(groupRepository.getChannelById('group')?.avatar, 'pokemon:25');

    const mainGroupResetRes = await fetch(`${baseUrl}/api/group/channels/group/avatar`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ avatar: '' }),
    });
    assert.equal(mainGroupResetRes.status, 200);
    assert.equal(groupRepository.getChannelById('group')?.avatar, null);

    const badFormatRes = await fetch(`${baseUrl}/api/group/channels/${encodeURIComponent(projAvatarChannelId)}/avatar`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ avatar: 'pokemon:9999' }),
    });
    assert.equal(badFormatRes.status, 400);

    wsFrames.length = 0;
    const patchChannelRes = await fetch(`${baseUrl}/api/group/channels/${encodeURIComponent(projAvatarChannelId)}/avatar`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ avatar: 'ball:premier' }),
    });
    assert.equal(patchChannelRes.status, 200);
    const patchChannelJson = (await patchChannelRes.json()) as { channel: { avatar: string | null } };
    assert.equal(patchChannelJson.channel.avatar, 'ball:premier');
    assert.equal((await tasksService.readTask('proj-avatar'))?.avatar, 'ball:premier');
    assert.ok(wsFrames.some((f) => f.type === 'group_chat.channel'));

    // 3b. All-generation Gym Badges (Gen 1 Kanto ~ Gen 9 Paldea, 82 badges) + Main Group League Emblem (`badge:league`)
    //     are accepted, persisted, and bidirectionally synced to the project group channel.
    const allGenBadges = [
      // Gen 1 Kanto (8)
      'badge:boulder', 'badge:cascade', 'badge:thunder', 'badge:rainbow',
      'badge:soul', 'badge:marsh', 'badge:volcano', 'badge:earth',
      // Gen 2 Johto (8)
      'badge:zephyr', 'badge:hive', 'badge:plain', 'badge:fog',
      'badge:storm', 'badge:mineral', 'badge:glacier', 'badge:rising',
      // Gen 3 Hoenn (8)
      'badge:stone', 'badge:knuckle', 'badge:dynamo', 'badge:heat',
      'badge:balance', 'badge:feather', 'badge:mind', 'badge:rain',
      // Gen 4 Sinnoh (8)
      'badge:coal', 'badge:forest', 'badge:cobble', 'badge:fen',
      'badge:relic', 'badge:mine', 'badge:icicle', 'badge:beacon',
      // Gen 5 Unova (10)
      'badge:trio', 'badge:basic', 'badge:insect', 'badge:bolt', 'badge:quake',
      'badge:jet', 'badge:freeze', 'badge:legend', 'badge:toxic', 'badge:wave',
      // Gen 6 Kalos (8)
      'badge:bug', 'badge:cliff', 'badge:rumble', 'badge:plant',
      'badge:voltage', 'badge:fairy', 'badge:psychic', 'badge:iceberg',
      // Gen 7 Alola (4)
      'badge:alola-melemele', 'badge:alola-akala', 'badge:alola-ulaula', 'badge:alola-poni',
      // Gen 8 Galar (10)
      'badge:galar-grass', 'badge:galar-water', 'badge:galar-fire', 'badge:galar-fighting', 'badge:galar-ghost',
      'badge:galar-fairy', 'badge:galar-rock', 'badge:galar-ice', 'badge:galar-dark', 'badge:galar-dragon',
      // Gen 9 Paldea (18)
      'badge:paldea-bug', 'badge:paldea-grass', 'badge:paldea-electric', 'badge:paldea-water',
      'badge:paldea-normal', 'badge:paldea-ghost', 'badge:paldea-psychic', 'badge:paldea-ice',
      'badge:paldea-rock', 'badge:paldea-flying', 'badge:paldea-steel', 'badge:paldea-ground',
      'badge:paldea-dragon', 'badge:paldea-dark', 'badge:paldea-fire', 'badge:paldea-poison',
      'badge:paldea-fairy', 'badge:paldea-fighting',
      // League Emblem
      'badge:league',
    ];
    assert.equal(new Set(allGenBadges).size, 83, '82 regional badges + badge:league must all be distinct');
    for (const validBadge of allGenBadges) {
      const badgeRes = await fetch(`${baseUrl}/api/tasks/proj-avatar`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avatar: validBadge }),
      });
      assert.equal(badgeRes.status, 200, `expected ${validBadge} to be accepted`);
      assert.equal((await tasksService.readTask('proj-avatar'))?.avatar, validBadge);
      assert.equal(groupRepository.getChannelById(projAvatarChannelId)?.avatar, validBadge);
    }

    // Invalid badge key must still be rejected with 400 INVALID_AVATAR.
    const badBadgeRes = await fetch(`${baseUrl}/api/tasks/proj-avatar`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ avatar: 'badge:not-a-real-gym' }),
    });
    assert.equal(badBadgeRes.status, 400);
    const badBadgeBody = (await badBadgeRes.json()) as { code?: string };
    assert.equal(badBadgeBody.code, 'INVALID_AVATAR');

    // Resetting to null also syncs bidirectionally.
    const resetRes = await fetch(`${baseUrl}/api/group/channels/${encodeURIComponent(projAvatarChannelId)}/avatar`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ avatar: null }),
    });
    assert.equal(resetRes.status, 200);
    assert.equal(groupRepository.getChannelById(projAvatarChannelId)?.avatar, null);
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

    // 5. Lifelong partner lock: `PATCH /api/agents/:id { avatarPokemonId: 94 }` is rejected with 400 `AVATAR_LOCKED`;
    //    evolving Charmander (#4 -> Charmeleon #5 @Lv.16) via `POST /api/agents/:id/evolve` propagates in real time
    //    to BOTH project group & DM participants + broadcasts WS update + reflects in `listMembers()`.
    const lockedPatchRes = await fetch(`${baseUrl}/api/agents/fe-avatar`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ avatarPokemonId: 94 }),
    });
    assert.equal(lockedPatchRes.status, 400);
    const lockedPatchJson = (await lockedPatchRes.json()) as { code?: string };
    assert.equal(lockedPatchJson.code, 'AVATAR_LOCKED');

    agentsRepository.recordSessionTokens('fe-avatar', 'sess-fe-avatar', 41_000_000);
    wsFrames.length = 0;
    const evolveAgentRes = await fetch(`${baseUrl}/api/agents/fe-avatar/evolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(evolveAgentRes.status, 200);
    const evolveAgentJson = (await evolveAgentRes.json()) as {
      ok: boolean;
      fromPokemonId: number;
      toPokemonId: number;
    };
    assert.equal(evolveAgentJson.ok, true);
    assert.equal(evolveAgentJson.fromPokemonId, 4);
    assert.equal(evolveAgentJson.toPokemonId, 5);

    const channelsAfterAgentUpdate = groupService.listChannels().channels;
    const updatedProjChannel = channelsAfterAgentUpdate.find((ch) => ch.id === projAvatarChannelId);
    const updatedDmChannel = channelsAfterAgentUpdate.find((ch) => ch.id === dmCreated.channel.id);
    assert.equal(updatedProjChannel?.participants.find((p) => p.agentId === 'fe-avatar')?.avatarPokemonId, 5);
    assert.equal(updatedDmChannel?.participants.find((p) => p.sessionId === 'sess-fe-avatar')?.avatarPokemonId, 5);

    const membersAfter = await groupService.listMembers({ scope: 'local' });
    assert.equal(
      membersAfter.members.find((m) => m.sessionId === 'sess-fe-avatar')?.avatarPokemonId,
      5,
    );

    // 6. Backfill preserves project custom `avatar` when creating missing project group channels.
    const nowIso = new Date().toISOString();
    tasksRepository.createTask({
      id: 'proj-backfill-avatar',
      title: '回填带头像项目',
      status: 'in_progress',
      priority: 'medium',
      avatar: 'ball:great',
      taskDir: path.join(root, 'tasks', 'proj-backfill-avatar'),
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    agentsRepository.bindProjectMember({
      projectId: 'proj-backfill-avatar',
      agentId: 'fe-avatar',
      memberRole: 'dev',
    });
    const backfillRes = await tasksService.backfillActiveProjectGroupChats();
    const backfilledChannel = groupRepository.findProjectChannel('node-self', 'proj-backfill-avatar');
    assert.ok(backfilledChannel);
    assert.ok(backfillRes.createdChannels.includes(backfilledChannel.id));
    assert.equal(backfilledChannel.avatar, 'ball:great');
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
    getFindProjectChannelId: () => (_nodeId, projectId) => `project:11111111-1111-4111-8111-${projectId.padEnd(12, '0').slice(0, 12)}`,
    getOnProjectMemberNewlyBound: () => (payload) => {
      onboardingCalls.push(payload);
    },
  });

  try {
    agentsRepository.createAgent({
      id: 'adas-pm',
      name: 'ADAS PM',
      isCoordinator: false,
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
    assert.equal(onboardingCalls[0].projectChannelId, 'project:11111111-1111-4111-8111-proj-onboard');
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

test('Plan A: subtasks reuse parent project taskDir without creating standalone folders, fall back on missing legacy dir, and deleteTask never harms parent dir', async () => {
  const root = createTempWorkbench();
  const { db, repository, agentsRepository } = createMemoryTasksRepo();
  const service = createTasksService({
    workbenchRoot: root,
    repository,
    agentsRepository,
    broadcast: () => undefined,
    ensureWorkbenchProject: () => 'proj-root',
    resolveRepoProjectId: () => null,
    listAllPtySnapshots: () => [],
  });

  try {
    // 1. Top-level project creates its own `tasks/<id>` directory.
    const parent = await service.createTask({
      id: 'parent-proj',
      title: '主项目',
    });
    const parentDir = path.join(root, 'tasks', 'parent-proj');
    assert.equal(parent.taskDir, parentDir);
    assert.equal(fs.existsSync(parentDir), true);

    const parentReadme = path.join(parentDir, 'README.md');
    fs.writeFileSync(parentReadme, '# 主项目核心文档\n不能被删除\n', 'utf8');

    // 2. Creating a subtask MUST NOT create `tasks/<subtaskId>` and MUST reuse parent's `taskDir`.
    const subtask = await service.createTask({
      id: 'sub-no-dir',
      title: '不建独立目录的子任务',
      parentId: 'parent-proj',
    });
    const standaloneSubDir = path.join(root, 'tasks', 'sub-no-dir');
    assert.equal(fs.existsSync(standaloneSubDir), false, 'subtask must NOT create a standalone folder under tasks/');
    assert.equal(subtask.taskDir, parentDir);
    assert.equal(repository.getTask('sub-no-dir')?.taskDir, parentDir);
    assert.ok(subtask.files.some((f) => f.relativePath === 'README.md'));

    // 3. Legacy subtask in DB pointing to a non-existent `tasks/<legacySubId>` falls back to parent `taskDir` on read & heals on update.
    const nowIso = new Date().toISOString();
    const missingLegacySubDir = path.join(root, 'tasks', 'legacy-deleted-shell');
    assert.equal(fs.existsSync(missingLegacySubDir), false);
    repository.createTask({
      id: 'legacy-deleted-shell',
      title: '旧空壳子任务',
      parentId: 'parent-proj',
      status: 'in_progress',
      priority: 'medium',
      taskDir: missingLegacySubDir,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const hydratedLegacy = await service.readTask('legacy-deleted-shell');
    assert.ok(hydratedLegacy);
    assert.equal(hydratedLegacy.taskDir, parentDir);
    assert.equal(fs.existsSync(missingLegacySubDir), false);

    const updatedLegacy = await service.updateTask('legacy-deleted-shell', { status: 'done' });
    assert.equal(updatedLegacy.taskDir, parentDir);
    assert.equal(repository.getTask('legacy-deleted-shell')?.taskDir, parentDir);

    // 4. Deleting subtasks MUST NEVER delete or modify the parent project directory or its files.
    const delSub1 = await service.deleteTask('sub-no-dir');
    assert.equal(delSub1.deleted, true);
    assert.equal(await service.readTask('sub-no-dir'), null);
    assert.equal(fs.existsSync(parentDir), true, 'parent project directory must remain intact after deleting subtask');
    assert.equal(fs.readFileSync(parentReadme, 'utf8'), '# 主项目核心文档\n不能被删除\n');

    const delSub2 = await service.deleteTask('legacy-deleted-shell');
    assert.equal(delSub2.deleted, true);
    assert.equal(fs.existsSync(parentDir), true);
    assert.equal(fs.readFileSync(parentReadme, 'utf8'), '# 主项目核心文档\n不能被删除\n');

    // 5. Deleting the top-level project itself still cleans up its own dedicated folder.
    const delParent = await service.deleteTask('parent-proj');
    assert.equal(delParent.deleted, true);
    assert.equal(fs.existsSync(parentDir), false);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('normalizes self remote agentNodeId (assignedNodeIdOnHub, selfPeerId & selfNodeAliases) on write/read without hijacking same-name remote agents', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tasks-self-node-normalize-'));
  const { db, repository, agentsRepository } = createMemoryTasksRepo();
  let selfRemoteNodeId: string | null = 'node-63b0110dc139';
  const selfPeerId = 'peer-self-win-001';
  const syncedGroupInputs: Array<{ projectId: string; members: Array<{ agentId: string; agentNodeId?: string; isCoordinator?: boolean; name?: string | null }> }> = [];
  const newlyBoundPayloads: Array<{ agentId: string; agentNodeId: string }> = [];

  const service = createTasksService({
    workbenchRoot: root,
    nodeId: selfPeerId,
    repository,
    agentsRepository,
    broadcast: () => undefined,
    ensureWorkbenchProject: () => 'proj-root',
    resolveRepoProjectId: () => null,
    listAllPtySnapshots: () => [],
    getSelfPeerId: () => selfPeerId,
    getFindProjectChannelId: () => (_nodeId, projectId) => `project:11111111-1111-4111-8111-${projectId.padEnd(12, '0').slice(0, 12)}`,
    getSyncProjectGroupChannel: () => (input) => {
      syncedGroupInputs.push({
        projectId: input.projectId,
        members: input.members,
      });
      return { channel: null, created: false };
    },
    getOnProjectMemberNewlyBound: () => (payload) => {
      newlyBoundPayloads.push({ agentId: payload.agentId, agentNodeId: payload.agentNodeId });
    },
  });

  try {
    agentsRepository.createAgent({
      id: 'win-qa-2',
      nodeId: selfPeerId,
      name: 'Win 验收 2 号',
      isCoordinator: false,
      provider: 'codex',
      workspaceDir: path.join(root, 'agents', 'win-qa-2'),
    });
    agentsRepository.createAgent({
      id: 'win-eng-1',
      nodeId: selfPeerId,
      name: 'Win 工程 1 号',
      isCoordinator: false,
      provider: 'codex',
      workspaceDir: path.join(root, 'agents', 'win-eng-1'),
    });

    // 1. `createTask` persists canonical `selfPeerId` for local members while keeping remote peerIds untouched.
    const created = await service.createTask({
      id: 'app-core',
      title: 'app-core 标记改图',
      members: [
        { agentId: 'win-eng-1', memberRole: 'member' },
        { agentId: 'mac-pm', agentNodeId: 'node-mac-peer', memberRole: 'member' },
        { agentId: 'other-dev', agentNodeId: 'node-other', memberRole: 'member' },
      ],
    });
    const rawCreatedRows = agentsRepository.listProjectMembers({ projectNodeId: selfPeerId, projectId: 'app-core' });
    assert.equal(rawCreatedRows.find((m) => m.agentId === 'win-eng-1')?.agentNodeId, selfPeerId);
    assert.equal(rawCreatedRows.find((m) => m.agentId === 'mac-pm')?.agentNodeId, 'node-mac-peer');
    assert.equal(rawCreatedRows.find((m) => m.agentId === 'other-dev')?.agentNodeId, 'node-other');
    assert.equal(created.members?.find((m) => m.agentId === 'win-eng-1')?.agentNodeId, selfPeerId);

    // 2. `bindTaskMember` with `selfPeerId` validates local agent existence and emits canonical `selfPeerId`.
    const boundSelf = await service.bindTaskMember('app-core', {
      agentId: 'win-qa-2',
      agentNodeId: selfPeerId,
      memberRole: 'pm',
    });
    assert.equal(boundSelf.member.agentNodeId, selfPeerId);
    assert.equal(
      agentsRepository.listProjectMembers({ projectNodeId: selfPeerId, projectId: 'app-core' }).find((m) => m.agentId === 'win-qa-2')?.agentNodeId,
      selfPeerId,
    );
    assert.equal(newlyBoundPayloads.at(-1)?.agentId, 'win-qa-2');
    assert.equal(newlyBoundPayloads.at(-1)?.agentNodeId, selfPeerId);

    // Passing `selfPeerId` for a non-existent local agent still fails with AGENT_NOT_FOUND.
    await assert.rejects(
      () => service.bindTaskMember('app-core', { agentId: 'ghost-agent', agentNodeId: selfPeerId }),
      /not found/i,
    );

    // 3. Foreign node carrying the SAME agentId (`win-qa-2`) never collides with local `selfPeerId` agent!
    const boundSameNameRemote = await service.bindTaskMember('app-core', {
      agentId: 'win-qa-2',
      agentNodeId: 'node-foreign-mac',
      memberRole: 'member',
    });
    assert.equal(boundSameNameRemote.member.agentNodeId, 'node-foreign-mac');
    const bothRows = agentsRepository.listProjectMembers({ projectNodeId: selfPeerId, projectId: 'app-core' })
      .filter((m) => m.agentId === 'win-qa-2');
    assert.equal(bothRows.length, 2);

    // Unbinding with explicit `agentNodeId` removes ONLY the remote peer's agent, leaving local intact!
    const unbindRemoteOnly = await service.unbindTaskMember('app-core', 'win-qa-2', 'node-foreign-mac');
    assert.equal(unbindRemoteOnly.removed, true);
    const remainingRows = agentsRepository.listProjectMembers({ projectNodeId: selfPeerId, projectId: 'app-core' })
      .filter((m) => m.agentId === 'win-qa-2');
    assert.equal(remainingRows.length, 1);
    assert.equal(remainingRows[0]?.agentNodeId, selfPeerId);

    // `unbindRemoteAgentFromAllProjects` cleans up borrowed memberships across projects when a remote agent archives.
    await service.bindTaskMember('app-core', {
      agentId: 'win-qa-2',
      agentNodeId: 'node-foreign-mac',
      memberRole: 'member',
    });
    const cleanup = await service.unbindRemoteAgentFromAllProjects(['node-foreign-mac'], 'win-qa-2', 'Remote QA');
    assert.deepEqual(cleanup.affectedTaskIds, ['app-core']);
    assert.equal(
      agentsRepository.listProjectMembers({ projectNodeId: selfPeerId, projectId: 'app-core' })
        .some((m) => m.agentId === 'win-qa-2' && m.agentNodeId === 'node-foreign-mac'),
      false,
    );

    const listedMembers = await service.listTaskMembers('app-core');
    assert.equal(listedMembers.find((m) => m.agentId === 'win-qa-2')?.agentNodeId, selfPeerId);
    assert.equal(listedMembers.find((m) => m.agentId === 'mac-pm')?.agentNodeId, 'node-mac-peer');
    assert.equal(listedMembers.find((m) => m.agentId === 'other-dev')?.agentNodeId, 'node-other');

    const hydratedTask = await service.readTask('app-core');
    assert.equal(hydratedTask?.members?.find((m) => m.agentId === 'win-qa-2')?.agentNodeId, selfPeerId);

    const payload = await service.listTasksPayload();
    const listedTask = payload.tasks.find((t) => t.id === 'app-core');
    assert.equal(listedTask?.members?.find((m) => m.agentId === 'win-qa-2')?.agentNodeId, selfPeerId);

    syncedGroupInputs.length = 0;
    await service.syncProjectGroupChat('app-core', { onlyIfExists: false });
    assert.equal(syncedGroupInputs.at(-1)?.members.find((m) => m.agentId === 'win-qa-2')?.agentNodeId, selfPeerId);
    assert.equal(syncedGroupInputs.at(-1)?.members.find((m) => m.agentId === 'mac-pm')?.agentNodeId, 'node-mac-peer');
    assert.equal(syncedGroupInputs.at(-1)?.members.find((m) => m.agentId === 'other-dev')?.agentNodeId, 'node-other');
    const syncedMembers = syncedGroupInputs.at(-1)!.members;
    assert.equal(syncedMembers.find((m) => m.agentId === 'mac-pm')!.isCoordinator, undefined);
    assert.equal(syncedMembers.find((m) => m.agentId === 'mac-pm')!.name, undefined);
    assert.equal(syncedMembers.find((m) => m.agentId === 'win-qa-2')!.isCoordinator, false);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('propagates authoritative projectStatus to project group channels across closeTask, updateTask, and legacy live DB lookup', async () => {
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
  groupService.handleWebSocketConnection({
    readyState: 1,
    send: (payload: string) => {
      wsFrames.push(JSON.parse(payload) as Record<string, unknown>);
    },
    on: () => undefined,
  });

  try {
    agentsRepository.createAgent({
      id: 'eng-archive',
      name: '工程归档测试',
      isCoordinator: false,
      provider: 'claude',
      sessionId: 'sess-eng-archive',
      avatarPokemonId: 25,
      workspaceDir: path.join(root, 'agents', 'eng-archive'),
      launchCwd: path.join(root, 'agents', 'eng-archive'),
    });

    await tasksService.createTask({
      id: 'proxy-deploy',
      title: '美西独享代理部署',
      status: 'in_progress',
      members: [{ agentId: 'eng-archive', memberRole: 'pm' }],
    });

    const initialChannel = groupService
      .listChannels()
      .channels.find((ch) => ch.projectId === 'proxy-deploy');
    assert.ok(initialChannel);
    assert.equal(initialChannel.projectStatus, 'in_progress');

    // Archiving via closeTask updates stored project_status and broadcasts group_chat.channel.
    wsFrames.length = 0;
    await tasksService.closeTask('proxy-deploy', { mode: 'archive_only' });

    const archivedChannel = groupService
      .listChannels()
      .channels.find((ch) => ch.id === initialChannel.id);
    assert.equal(archivedChannel?.projectStatus, 'archived');
    const archivedWsFrame = wsFrames.find(
      (frame) =>
        frame.type === 'group_chat.channel'
        && (frame.channel as { id?: string; projectStatus?: string })?.id === initialChannel.id
        && (frame.channel as { projectStatus?: string })?.projectStatus === 'archived',
    );
    assert.ok(archivedWsFrame);

    // When project_status is updated via sync/closeTask, it persists cleanly; verify reactivation restores in_progress.
    const hydratedArchived = groupService
      .listChannels()
      .channels.find((ch) => ch.id === initialChannel.id);
    assert.equal(hydratedArchived?.projectStatus, 'archived');

    // Reactivating via updateTask syncs projectStatus back to in_progress and broadcasts over /ws/group.
    wsFrames.length = 0;
    await tasksService.updateTask('proxy-deploy', { status: 'in_progress' });
    const reactivatedChannel = groupService
      .listChannels()
      .channels.find((ch) => ch.id === initialChannel.id);
    assert.equal(reactivatedChannel?.projectStatus, 'in_progress');
    const reactivatedWsFrame = wsFrames.find(
      (frame) =>
        frame.type === 'group_chat.channel'
        && (frame.channel as { id?: string; projectStatus?: string })?.id === initialChannel.id
        && (frame.channel as { projectStatus?: string })?.projectStatus === 'in_progress',
    );
    assert.ok(reactivatedWsFrame);

    // Re-bind active member then archive directly via `updateTask({ status: 'archived' })`:
    // MUST soft-unbind all active members (`unbound_at` set), move project into `archivedProjects`, and broadcast `agents_updated`!
    await tasksService.bindTaskMember('proxy-deploy', { agentId: 'eng-archive', memberRole: 'pm' });
    assert.equal(
      agentsRepository.listProjectMembers({ projectId: 'proxy-deploy', includeUnbound: false }).length,
      1,
    );
    await tasksService.updateTask('proxy-deploy', { status: 'archived' });
    assert.equal(
      agentsRepository.listProjectMembers({ projectId: 'proxy-deploy', includeUnbound: false }).length,
      0,
      'updateTask(status=archived) must soft-unbind all active project members',
    );
    const activeProjects = agentsRepository.listAgentProjectsMap({ agentNodeId: 'node-self' }).get('eng-archive') ?? [];
    const archivedProjects = agentsRepository.listAgentArchivedProjectsMap({ agentNodeId: 'node-self' }).get('eng-archive') ?? [];
    assert.equal(activeProjects.some((p) => p.projectId === 'proxy-deploy'), false);
    assert.equal(
      archivedProjects.some((p) => p.projectId === 'proxy-deploy' && Boolean(p.unboundAt)),
      true,
    );

    // Subtask (status='done') under an archived parent project MUST NOT leak or get promoted to top-level
    // when listing active tasks (`includeArchived: false`), while `includeArchived: true` returns both intact!
    await tasksService.createTask({
      id: 'proxy-deploy-sub-done',
      title: '已完成的归档项目子任务',
      parentId: 'proxy-deploy',
      status: 'done',
    });

    const activePayload = await tasksService.listTasksPayload({ includeArchived: false });
    assert.equal(activePayload.tasks.some((t) => t.id === 'proxy-deploy'), false);
    assert.equal(
      activePayload.tasks.some((t) => t.id === 'proxy-deploy-sub-done'),
      false,
      'subtask under archived parent must never leak into active list or get promoted to top-level',
    );

    const allPayload = await tasksService.listTasksPayload({ includeArchived: true });
    const archivedParent = allPayload.tasks.find((t) => t.id === 'proxy-deploy');
    const archivedChild = allPayload.tasks.find((t) => t.id === 'proxy-deploy-sub-done');
    assert.equal(archivedParent?.status, 'archived');
    assert.equal(archivedChild?.status, 'done');
    assert.equal(archivedChild?.parentId, 'proxy-deploy');

    // Restoring archived top-level project directly to `in_progress` brings both parent and subtask back cleanly,
    // and legacy top-level projects with `status: 'done'` remain readable without errors.
    await tasksService.updateTask('proxy-deploy', { status: 'in_progress' });
    const restoredPayload = await tasksService.listTasksPayload({ includeArchived: false });
    assert.equal(restoredPayload.tasks.find((t) => t.id === 'proxy-deploy')?.status, 'in_progress');
    assert.equal(restoredPayload.tasks.find((t) => t.id === 'proxy-deploy-sub-done')?.parentId, 'proxy-deploy');

    await tasksService.createTask({
      id: 'legacy-done-top-project',
      title: '历史已完成顶层项目',
      status: 'done',
    });
    const withLegacyDone = await tasksService.listTasksPayload({ includeArchived: false });
    assert.equal(withLegacyDone.tasks.find((t) => t.id === 'legacy-done-top-project')?.status, 'done');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('normalizeProjectAvatar accepts expanded Poké Ball, Evolution Stone, 18 Type, and Adventure Item pixel emblems while rejecting invalid keys', () => {
  const allowedKeys = [
    // Expanded Poké Balls (22)
    'ball:master', 'ball:poke', 'ball:great', 'ball:ultra', 'ball:premier',
    'ball:luxury', 'ball:quick', 'ball:dusk', 'ball:timer', 'ball:dive',
    'ball:nest', 'ball:repeat', 'ball:heal', 'ball:love', 'ball:moon',
    'ball:fast', 'ball:heavy', 'ball:level', 'ball:lure', 'ball:friend',
    'ball:beast', 'ball:dream',
    // Evolution Stones & Power Stones (14)
    'stone:fire', 'stone:water', 'stone:thunder', 'stone:leaf', 'stone:moon',
    'stone:sun', 'stone:shiny', 'stone:dusk', 'stone:dawn', 'stone:ice',
    'stone:eviolite', 'stone:everstone', 'stone:keystone', 'stone:tera-orb',
    // 18 Types (18)
    'type:normal', 'type:fire', 'type:water', 'type:grass', 'type:electric',
    'type:ice', 'type:fighting', 'type:poison', 'type:ground', 'type:flying',
    'type:psychic', 'type:bug', 'type:rock', 'type:ghost', 'type:dragon',
    'type:dark', 'type:steel', 'type:fairy',
    // Classic Items & Berries (12)
    'item:rare-candy', 'item:exp-share', 'item:pokedex', 'item:poke-flute',
    'item:oran-berry', 'item:sitrus-berry', 'item:potion', 'item:lucky-egg',
    'item:leftovers', 'item:silph-scope', 'item:rainbow-wing', 'item:gs-ball',
    // Existing badges & legacy pokemon:<1..1025>
    'badge:league', 'badge:boulder', 'pokemon:25',
  ];

  for (const key of allowedKeys) {
    assert.equal(normalizeProjectAvatar(key), key);
  }
  assert.equal(normalizeProjectAvatar(null), null);
  assert.equal(normalizeProjectAvatar(''), null);

  for (const invalid of ['ball:invalid', 'stone:unknown', 'type:bird', 'item:fake', 'pokemon:0', 'pokemon:1026']) {
    assert.throws(() => normalizeProjectAvatar(invalid), { name: 'AppError' });
  }
});

test('offboarding snapshots the exact departing peer before removal, once per successful unbind', async () => {
  const root = createTempWorkbench();
  const { db, repository, agentsRepository } = createMemoryTasksRepo();
  const nodeId = 'node-self';
  const projectId = 'app-core';
  const agentId = 'staff';
  const calls: OnProjectMemberUnboundPayload[] = [];
  db.exec(APP_CONFIG_TABLE_SCHEMA_SQL);
  const syncService = createSyncService({
    repository: createSyncRepository(() => db),
    getSelfPeerId: () => nodeId,
    getSelfDisplayName: () => 'Test',
    getSelfPlatform: () => 'darwin',
  });
  const service = createTasksService({
    workbenchRoot: root, nodeId, repository, agentsRepository, syncService,
    broadcast: () => undefined,
    getFindProjectChannelId: () => () => 'project:test',
    getOnProjectMemberUnbound: () => (payload) => { calls.push(payload); },
  });
  const bind = (agentNodeId: string) => agentsRepository.bindProjectMember({
    projectNodeId: nodeId, projectId, agentNodeId, agentId, memberRole: 'pm',
  });
  try {
    const project = await service.createTask({ id: projectId, title: '正式项目', repos: ['app-core'] });
    agentsRepository.createAgent({
      id: agentId, nodeId, name: '本机员工', isCoordinator: false, sessionId: 'session-local',
      provider: 'codex', workspaceDir: path.join(root, 'agents', agentId),
    });
    db.prepare(`INSERT INTO replicated_agents (owner_peer_id, agent_id, name, bound_session_id, provider)
      VALUES (?, ?, ?, ?, ?)`).run('node-peer', agentId, '异机员工', 'session-peer', 'agy');
    bind(nodeId);
    bind('node-peer');
    await assert.rejects(service.unbindTaskMember(projectId, agentId), { code: 'AMBIGUOUS_AGENT_NODE' });
    assert.equal((await service.unbindTaskMember(projectId, agentId, 'unknown')).removed, false);
    const results = await Promise.all([1, 2].map(() => service.unbindTaskMember(projectId, agentId, 'node-peer')));
    assert.deepEqual(results.map((item) => item.removed), [true, false]);
    assert.deepEqual(calls, [{
      projectNodeId: nodeId, projectId, projectTitle: project.title, projectDir: project.taskDir,
      repos: ['app-core'], projectChannelId: 'project:test', memberRole: 'pm',
      agentId, agentNodeId: 'node-peer', agentName: '异机员工', provider: 'agy', sessionId: 'session-peer',
    }]);
    assert.equal((await service.unbindTaskMember(projectId, agentId)).removed, true);
    assert.equal(calls[1]?.sessionId, 'session-local');
    bind('node-peer');
    await service.unbindTaskMember(projectId, agentId);
    assert.deepEqual(calls.map((item) => item.agentNodeId), ['node-peer', nodeId, 'node-peer']);
    db.prepare('UPDATE replicated_agents SET deleted_at = ?').run(new Date().toISOString());
    bind('node-peer');
    await service.unbindTaskMember(projectId, agentId);
    bind('unknown');
    await service.unbindTaskMember(projectId, agentId);
    assert.equal(calls.length, 3);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('offboarding skips coordinators, never-started and archived staff, archived projects and subtasks', async () => {
  const root = createTempWorkbench();
  const { db, repository, agentsRepository } = createMemoryTasksRepo();
  const nodeId = 'node-self';
  const calls: string[] = [];
  const service = createTasksService({
    workbenchRoot: root, nodeId, repository, agentsRepository, broadcast: () => undefined,
    getOnProjectMemberUnbound: () => (payload) => { calls.push(payload.agentId); },
  });
  try {
    await service.createTask({ id: 'app-core', title: '项目' });
    await service.createTask({ id: 'sub', parentId: 'app-core', title: '子任务' });
    await service.createTask({ id: 'old', title: '旧项目' });
    await service.updateTask('old', { status: 'archived' });
    for (const [id, projectId] of [
      ['chief', 'app-core'], ['unused', 'app-core'], ['archived', 'app-core'], ['substaff', 'sub'], ['oldstaff', 'old'],
    ] as const) {
      agentsRepository.createAgent({
        id, nodeId, name: id, provider: 'codex', workspaceDir: path.join(root, 'agents', id),
        isCoordinator: id === 'chief', sessionId: id === 'unused' ? null : 'session-' + id,
      });
      agentsRepository.bindProjectMember({ projectNodeId: nodeId, projectId, agentNodeId: nodeId, agentId: id, memberRole: 'member' });
      if (id === 'archived') db.prepare("UPDATE workbench_agents SET status = 'archived' WHERE id = ?").run(id);
      assert.equal((await service.unbindTaskMember(projectId, id, nodeId)).removed, true);
    }
    assert.deepEqual(calls, []);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
