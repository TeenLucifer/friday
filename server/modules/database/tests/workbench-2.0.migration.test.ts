import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';

import { migrateV210ToV300 } from '@/modules/database/migrate-v2-to-v3.js';
import { runMigrations } from '@/modules/database/migrations.js';
import { createGroupChatRepository } from '@/modules/database/repositories/group-chat.db.js';
import { createWorkbenchAgentsRepository } from '@/modules/database/repositories/agents.db.js';
import { createWorkbenchTasksRepository } from '@/modules/database/repositories/tasks.db.js';
import { INIT_SCHEMA_SQL } from '@/modules/database/schema.js';

describe('FRIDAY 2.0 SQLite schema migration (workbench_tasks 5-state + workbench_agents + workbench_project_members)', () => {
  it('safely rebuilds legacy 3-state workbench_tasks to 5-state CHECK + assignee_agent_id without losing any rows or child foreign keys', () => {
    const db = new Database(':memory:');
    try {
      db.exec(INIT_SCHEMA_SQL);
      db.exec('PRAGMA foreign_keys = OFF');
      db.exec(`
        DROP TABLE IF EXISTS workbench_project_members;
        DROP TABLE IF EXISTS workbench_agents;
        DROP TABLE IF EXISTS workbench_task_artifacts;
        DROP TABLE IF EXISTS workbench_task_checklist;
        DROP TABLE IF EXISTS workbench_task_sessions;
        DROP TABLE IF EXISTS workbench_task_repos;
        DROP TABLE IF EXISTS workbench_tasks;

        CREATE TABLE workbench_tasks (
          node_id TEXT NOT NULL DEFAULT 'local',
          id TEXT NOT NULL,
          title TEXT NOT NULL,
          parent_id TEXT,
          status TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'done', 'archived')),
          priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high')),
          sort_order INTEGER NOT NULL DEFAULT 0,
          description TEXT NOT NULL DEFAULT '',
          avatar_pokemon_id INTEGER,
          task_dir TEXT NOT NULL DEFAULT '',
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (node_id, id)
        );
        CREATE TABLE workbench_task_repos (
          node_id TEXT NOT NULL DEFAULT 'local',
          task_id TEXT NOT NULL,
          repo_name TEXT NOT NULL,
          PRIMARY KEY (node_id, task_id, repo_name),
          FOREIGN KEY (node_id, task_id) REFERENCES workbench_tasks(node_id, id) ON DELETE CASCADE
        );
        CREATE TABLE workbench_task_sessions (
          node_id TEXT NOT NULL DEFAULT 'local',
          task_id TEXT NOT NULL,
          provider TEXT NOT NULL,
          session_id TEXT NOT NULL,
          label TEXT,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (node_id, task_id, provider, session_id),
          FOREIGN KEY (node_id, task_id) REFERENCES workbench_tasks(node_id, id) ON DELETE CASCADE
        );
        CREATE TABLE workbench_task_checklist (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          node_id TEXT NOT NULL DEFAULT 'local',
          task_id TEXT NOT NULL,
          text TEXT NOT NULL,
          done INTEGER NOT NULL DEFAULT 0,
          sort_order INTEGER NOT NULL DEFAULT 0,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (node_id, task_id) REFERENCES workbench_tasks(node_id, id) ON DELETE CASCADE
        );
        CREATE TABLE workbench_task_artifacts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          node_id TEXT NOT NULL DEFAULT 'local',
          task_id TEXT NOT NULL,
          path TEXT NOT NULL,
          label TEXT NOT NULL DEFAULT '',
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (node_id, task_id) REFERENCES workbench_tasks(node_id, id) ON DELETE CASCADE
        );
      `);
      db.exec('PRAGMA foreign_keys = ON');

      // Seed legacy task + child rows across all 4 child tables.
      db.prepare(`
        INSERT INTO workbench_tasks (node_id, id, title, status, priority, description, avatar_pokemon_id, task_dir)
        VALUES ('local', 'legacy-proj', '老项目', 'in_progress', 'high', '保留全部历史数据', 150, '/wb/tasks/legacy-proj')
      `).run();
      db.prepare(`INSERT INTO workbench_task_repos (node_id, task_id, repo_name) VALUES ('local', 'legacy-proj', 'claudecodeui')`).run();
      db.prepare(`INSERT INTO workbench_task_sessions (node_id, task_id, provider, session_id, label) VALUES ('local', 'legacy-proj', 'agy', 'sess-legacy-1', '主会话')`).run();
      db.prepare(`INSERT INTO workbench_task_checklist (node_id, task_id, text, done, sort_order) VALUES ('local', 'legacy-proj', '老检查项', 1, 0)`).run();
      db.prepare(`INSERT INTO workbench_task_artifacts (node_id, task_id, path, label) VALUES ('local', 'legacy-proj', 'tasks/legacy-proj/report.md', '报告')`).run();

      // Confirm legacy 3-state table rejects `'todo'` BEFORE migration.
      assert.throws(() => {
        db.prepare(`INSERT INTO workbench_tasks (node_id, id, title, status) VALUES ('local', 'pre-todo', 'T', 'todo')`).run();
      });

      // Run full INIT_SCHEMA_SQL + runMigrations TWICE (exact boot sequence) to confirm smooth upgrade and idempotency.
      db.exec(INIT_SCHEMA_SQL);
      runMigrations(db);
      db.exec(INIT_SCHEMA_SQL);
      runMigrations(db);

      const tasksRepo = createWorkbenchTasksRepository(() => db);
      const agentsRepo = createWorkbenchAgentsRepository(() => db);

      // 1. Legacy parent + ALL 4 child tables survived untouched!
      const restored = tasksRepo.getTask('legacy-proj', 'local');
      assert.ok(restored);
      assert.equal(restored.title, '老项目');
      assert.equal(restored.status, 'in_progress');
      assert.equal(restored.avatarPokemonId, 150);
      assert.equal(restored.assigneeAgentId, null);
      assert.deepEqual(restored.repos, ['claudecodeui']);
      // `tasks.db.ts` no longer reads/writes retired `workbench_task_sessions`, while legacy SQLite rows survive upgrade intact.
      assert.deepEqual(restored.sessions, []);
      const legacySessionsRows = db
        .prepare("SELECT provider, session_id AS id, label FROM workbench_task_sessions WHERE task_id = 'legacy-proj'")
        .all() as Array<{ provider: string; id: string; label: string | null }>;
      assert.deepEqual(legacySessionsRows, [{ provider: 'agy', id: 'sess-legacy-1', label: '主会话' }]);
      assert.equal(restored.checklistItems.length, 1);
      assert.equal(restored.checklistItems[0].text, '老检查项');
      assert.equal(restored.artifacts.length, 1);
      assert.equal(restored.artifacts[0].label, '报告');

      // 2. Upgraded table accepts 5-state statuses (`todo`, `in_review`) and `assignee_agent_id`.
      const todoTask = tasksRepo.createTask({
        id: 'new-todo',
        title: '待办子任务',
        parentId: 'legacy-proj',
        status: 'todo',
        assigneeAgentId: 'agent-fe',
        taskDir: '/wb/tasks/new-todo',
      });
      assert.equal(todoTask.status, 'todo');
      assert.equal(todoTask.assigneeAgentId, 'agent-fe');

      const reviewTask = tasksRepo.updateTask('new-todo', { status: 'in_review' });
      assert.ok(reviewTask);
      assert.equal(reviewTask.status, 'in_review');

      // 3. `workbench_agents` + `workbench_project_members` exist, enforce partial unique session index, and round-trip cleanly.
      const agentA = agentsRepo.createAgent({
        id: 'agent-fe',
        name: '前端研发',
        provider: 'agy',
        sessionId: 'sess-fe-1',
        avatarPokemonId: 258,
        workspaceDir: '/wb/agents/agent-fe',
        launchCwd: '/wb/agents/agent-fe',
      });
      assert.equal(agentA.id, 'agent-fe');

      // Duplicate (node_id, provider, session_id) must be rejected by unique partial index,
      // while multiple agents with session_id = NULL are allowed!
      assert.throws(() => {
        agentsRepo.createAgent({
          id: 'agent-dup',
          name: '重复会话',
          provider: 'agy',
          sessionId: 'sess-fe-1',
        });
      });
      const unboundAgent1 = agentsRepo.createAgent({ id: 'agent-idle-1', name: '待分配1', sessionId: null });
      const unboundAgent2 = agentsRepo.createAgent({ id: 'agent-idle-2', name: '待分配2', sessionId: null });
      assert.equal(unboundAgent1.sessionId, null);
      assert.equal(unboundAgent2.sessionId, null);

      const bound = agentsRepo.bindProjectMember({
        projectId: 'legacy-proj',
        agentId: 'agent-fe',
        memberRole: 'dev',
      });
      assert.equal(bound.memberRole, 'dev');
      assert.equal(bound.agent?.name, '前端研发');

      // 4. Foreign key ON DELETE CASCADE on child tables still works after table rebuild.
      tasksRepo.deleteTask('legacy-proj', 'local');
      const remainingChildSessions = db
        .prepare("SELECT COUNT(*) AS cnt FROM workbench_task_sessions WHERE task_id = 'legacy-proj'")
        .get() as { cnt: number };
      assert.equal(remainingChildSessions.cnt, 0);

      const seededTemplates = agentsRepo.getTemplates();
      assert.equal(seededTemplates.globalTemplate.id, '__global__');
      assert.ok(seededTemplates.globalTemplate.content.includes('in_review'));
      runMigrations(db);
      const afterRestart = agentsRepo.getTemplates();
      assert.deepEqual(afterRestart, seededTemplates);

      // 6. Custom avatar columns exist on both `workbench_tasks` and `group_channels` and round-trip cleanly.
      const taskCols = (db.prepare('PRAGMA table_info(workbench_tasks)').all() as Array<{ name: string }>).map((c) => c.name);
      const channelCols = (db.prepare('PRAGMA table_info(group_channels)').all() as Array<{ name: string }>).map((c) => c.name);
      assert.ok(taskCols.includes('avatar'));
      assert.ok(channelCols.includes('avatar'));

      const avatarTask = tasksRepo.createTask({
        id: 'avatar-proj',
        title: '自定义头像项目',
        avatar: 'ball:master',
        taskDir: '/wb/tasks/avatar-proj',
      });
      assert.equal(avatarTask.avatar, 'ball:master');
      const updatedAvatarTask = tasksRepo.updateTask('avatar-proj', { avatar: 'pokemon:25' });
      assert.equal(updatedAvatarTask?.avatar, 'pokemon:25');

      const groupRepo = createGroupChatRepository(() => db);
      const upsertedCh = groupRepo.upsertChannel({
        id: 'project:local:avatar-proj',
        kind: 'group',
        title: '自定义头像项目 · 项目群',
        avatar: 'pokemon:25',
        participants: [],
      });
      assert.equal(upsertedCh.channel.avatar, 'pokemon:25');
      const updatedCh = groupRepo.updateChannelAvatar('project:local:avatar-proj', 'ball:premier');
      assert.equal(updatedCh?.avatar, 'ball:premier');
    } finally {
      db.close();
    }
  });

  it('losslessly migrates legacy 3-column workbench_project_members PK to 4-column composite PK and isolates cross-node same agentId', () => {
    const db = new Database(':memory:');
    try {
      db.exec(INIT_SCHEMA_SQL);
      db.exec('PRAGMA foreign_keys = OFF');
      db.exec(`
        DROP TABLE IF EXISTS workbench_project_members;
        CREATE TABLE workbench_project_members (
          project_node_id TEXT NOT NULL DEFAULT 'local',
          project_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          agent_node_id TEXT NOT NULL DEFAULT 'local',
          member_role TEXT NOT NULL DEFAULT 'member',
          joined_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          unbound_at DATETIME,
          PRIMARY KEY (project_node_id, project_id, agent_id)
        );
      `);
      db.exec('PRAGMA foreign_keys = ON');

      // Seed legacy rows before migration (both active and unbound).
      db.prepare(`
        INSERT INTO workbench_project_members (project_node_id, project_id, agent_id, agent_node_id, member_role, joined_at, unbound_at)
        VALUES
          ('local', 'proj-1', 'legacy-active', 'local', 'pm', '2026-12-01T00:00:00.000Z', NULL),
          ('local', 'proj-1', 'legacy-unbound', 'node-win', 'member', '2026-12-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z')
      `).run();

      // Run migration twice to verify lossless upgrade and idempotency.
      db.exec(INIT_SCHEMA_SQL);
      runMigrations(db);
      db.exec(INIT_SCHEMA_SQL);
      runMigrations(db);

      const pkCols = (db.prepare('PRAGMA table_info(workbench_project_members)').all() as Array<{ name: string; pk: number }>)
        .filter((col) => col.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((col) => col.name);
      assert.deepEqual(pkCols, ['project_node_id', 'project_id', 'agent_node_id', 'agent_id']);

      const agentsRepo = createWorkbenchAgentsRepository(() => db);
      const preserved = agentsRepo.listProjectMembers({ projectNodeId: 'local', projectId: 'proj-1', includeUnbound: true });
      assert.equal(preserved.length, 2);
      assert.equal(preserved.find((m) => m.agentId === 'legacy-active')?.memberRole, 'pm');
      assert.equal(preserved.find((m) => m.agentId === 'legacy-unbound')?.unboundAt, '2026-12-02T00:00:00.000Z');

      // Create a local agent with id `shared-eng` and bind BOTH local and remote `shared-eng` to `proj-2`.
      agentsRepo.createAgent({
        id: 'shared-eng',
        nodeId: 'local',
        name: 'Mac 工程 1 号',
      });

      const localMember = agentsRepo.bindProjectMember({
        projectNodeId: 'local',
        projectId: 'proj-2',
        agentNodeId: 'local',
        agentId: 'shared-eng',
        memberRole: 'pm',
      });
      const remoteMember = agentsRepo.bindProjectMember({
        projectNodeId: 'local',
        projectId: 'proj-2',
        agentNodeId: 'node-win',
        agentId: 'shared-eng',
        memberRole: 'member',
      });

      // Local join populates local agent; remote join MUST NOT cross-contaminate with local agent row.
      assert.equal(localMember.agent?.name, 'Mac 工程 1 号');
      assert.equal(remoteMember.agent, undefined);

      // Both rows coexist under the same (project_node_id, project_id) without overwriting each other.
      const members = agentsRepo.listProjectMembers({ projectNodeId: 'local', projectId: 'proj-2' });
      assert.equal(members.length, 2);
      const listedLocal = members.find((m) => m.agentNodeId === 'local');
      const listedRemote = members.find((m) => m.agentNodeId === 'node-win');
      assert.equal(listedLocal?.memberRole, 'pm');
      assert.equal(listedLocal?.agent?.name, 'Mac 工程 1 号');
      assert.equal(listedRemote?.memberRole, 'member');
      assert.equal(listedRemote?.agent, undefined);

      const byNode = agentsRepo.listProjectMembersByNode({ projectNodeId: 'local' }).get('proj-2') ?? [];
      assert.equal(byNode.length, 2);
      assert.equal(byNode.find((m) => m.agentNodeId === 'node-win')?.agent, undefined);

      // Precise unbind with agentNodeId only unbinds the remote member while keeping local member active.
      assert.equal(
        agentsRepo.unbindProjectMember({
          projectNodeId: 'local',
          projectId: 'proj-2',
          agentNodeId: 'node-win',
          agentId: 'shared-eng',
        }),
        true,
      );
      const remainingAfterRemoteUnbind = agentsRepo.listProjectMembers({ projectNodeId: 'local', projectId: 'proj-2' });
      assert.equal(remainingAfterRemoteUnbind.length, 1);
      assert.equal(remainingAfterRemoteUnbind[0]?.agentNodeId, 'local');

      // Legacy unbind without agentNodeId continues to work cleanly.
      assert.equal(
        agentsRepo.unbindProjectMember({
          projectNodeId: 'local',
          projectId: 'proj-2',
          agentId: 'shared-eng',
        }),
        true,
      );
      assert.equal(agentsRepo.listProjectMembers({ projectNodeId: 'local', projectId: 'proj-2' }).length, 0);
    } finally {
      db.close();
    }
  });
});

it('upgrades local, archived, mirrored and replayed employee identities twice without disturbing membership or customization', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(INIT_SCHEMA_SQL);
  for (const table of ['workbench_agents', 'replicated_agents']) {
    db.exec(`ALTER TABLE ${table} DROP COLUMN is_coordinator;
             ALTER TABLE ${table} ADD COLUMN role TEXT NOT NULL DEFAULT 'general';`);
  }
  db.exec(`
    DROP TABLE workbench_agent_templates;
    CREATE TABLE workbench_agent_templates (
      id TEXT PRIMARY KEY, kind TEXT, role_name TEXT, content TEXT, sort_order INTEGER,
      created_at TEXT, updated_at TEXT
    );
    CREATE UNIQUE INDEX idx_workbench_agent_templates_role_name ON workbench_agent_templates(role_name) WHERE kind = 'role';
    INSERT INTO workbench_agent_templates VALUES
      ('__global__', 'global', '', '手写通用模板  ', 0, 'old', 'saved'),
      ('role:1', 'role', '测试', '旧岗位', 1, 'old', 'saved');
    INSERT INTO workbench_agents (id, node_id, name, role, provider, session_id, status, avatar_pokemon_id, exp_tokens)
      VALUES ('lead', 'local', '总管', '总控', 'agy', 'first', 'active', 493, 999),
             ('friday-worker', 'local', '员工甲', '自定义职位', 'codex', 'second', 'active', 7, 100),
             ('old', 'local', '旧员工', '算法全栈', 'pi', 'third', 'archived', 6, 8);
    INSERT INTO workbench_project_members (project_node_id, project_id, agent_id, agent_node_id, member_role)
      VALUES ('local', 'demo', 'friday-worker', 'local', 'pm');
    INSERT INTO replicated_agents (owner_peer_id, agent_id, name, role, bound_session_id)
      VALUES ('remote', 'friday-worker', '远端总控', '总控', 'other');
    INSERT INTO sync_ops (origin_peer_id, origin_epoch, origin_seq, hlc, domain, entity_key, op_type, payload_json, local_change_seq)
      VALUES ('remote', 'epoch', 1, 'a', 'agent', 'one', 'upsert', '{"role":"总控","name":"远端总控"}', 1),
             ('local', 'epoch', 1, 'b', 'agent', 'two', 'upsert', '{"role":"自定义职位"}', 2),
             ('local', 'epoch', 2, 'c', 'project_member', 'three', 'upsert', '{"memberRole":"pm"}', 3);
  `);
  const repo = createWorkbenchAgentsRepository(() => db);
  for (let pass = 0; pass < 2; pass++) {
    runMigrations(db);
    assert.equal(repo.getAgent('lead')?.isCoordinator, true);
    assert.equal(repo.getAgent('old')?.status, 'archived');
    const worker = repo.getAgent('friday-worker')!;
    assert.equal(worker.isCoordinator, false);
    assert.equal(worker.sessionId, 'second');
    assert.equal(worker.expTokens, 100);
    assert.equal(worker.avatarPokemonId, 7);
    assert.equal('role' in worker, false);
    assert.deepEqual(db.prepare('SELECT member_role FROM workbench_project_members').get(), { member_role: 'pm' });
    assert.deepEqual(db.prepare('SELECT is_coordinator, bound_session_id FROM replicated_agents').get(),
      { is_coordinator: 1, bound_session_id: 'other' });
    for (const table of ['workbench_agents', 'replicated_agents', 'workbench_agent_templates']) {
      assert.equal(db.prepare(`SELECT name FROM pragma_table_info(?) WHERE name IN ('role', 'role_name', 'kind', 'sort_order')`).get(table), undefined);
    }
    assert.deepEqual(repo.getTemplates(), {
      globalTemplate: { id: '__global__', content: '手写通用模板  ', createdAt: 'old', updatedAt: 'saved' },
    });
    const rows = db.prepare('SELECT payload_json FROM sync_ops ORDER BY local_change_seq').pluck().all() as string[];
    assert.deepEqual(rows.map((x) => JSON.parse(x)), [{ name: '远端总控', isCoordinator: true }, { isCoordinator: false }, { memberRole: 'pm' }]);
    assert.deepEqual(db.pragma('foreign_key_check'), []);
  }
});

it('idempotently adds model & reasoning_effort columns to replicated_agents and seeds them in migrateV210ToV300', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(INIT_SCHEMA_SQL);
  db.exec('ALTER TABLE replicated_agents DROP COLUMN model;');
  db.exec('ALTER TABLE replicated_agents DROP COLUMN reasoning_effort;');

  runMigrations(db);
  runMigrations(db);

  const migratedCols = (
    db.prepare('PRAGMA table_info(replicated_agents)').all() as Array<{ name: string }>
  ).map((c) => c.name);
  assert.ok(migratedCols.includes('model'), 'runMigrations must idempotently add replicated_agents.model');
  assert.ok(
    migratedCols.includes('reasoning_effort'),
    'runMigrations must idempotently add replicated_agents.reasoning_effort',
  );

  db.prepare(
    `INSERT INTO workbench_agents (id, node_id, name, is_coordinator, provider, model, reasoning_effort, session_id, avatar_pokemon_id, exp_tokens, everstone, status)
     VALUES ('_friday', 'node-seed', '固拉多', 1, 'agy', 'gemini-4-carbon', 'high', 'sess-seed', 383, 500000, 0, 'active')`,
  ).run();
  migrateV210ToV300({
    db,
    selfPeerId: 'node-seed',
    selfDisplayName: 'Win-Seed',
    selfPlatform: 'win32',
  });
  const seededRep = db
    .prepare('SELECT model, reasoning_effort FROM replicated_agents WHERE owner_peer_id = ? AND agent_id = ?')
    .get('node-seed', '_friday') as { model: string | null; reasoning_effort: string | null } | undefined;
  assert.deepEqual(seededRep, { model: 'gemini-4-carbon', reasoning_effort: 'high' });
});
