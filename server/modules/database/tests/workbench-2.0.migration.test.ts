import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';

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
      assert.deepEqual(restored.sessions, [{ provider: 'agy', id: 'sess-legacy-1', label: '主会话' }]);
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
        role: '前端',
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

      // 5. `workbench_agent_templates` is seeded once with `__global__` + 3 core roles,
      //    and user deletions are never resurrected on subsequent migrations/restarts.
      const seededTemplates = agentsRepo.getTemplates();
      assert.equal(seededTemplates.globalTemplate.id, '__global__');
      assert.ok(seededTemplates.globalTemplate.content.includes('in_review'));
      assert.deepEqual(
        seededTemplates.roleTemplates.map((t) => ({ roleName: t.roleName, sortOrder: t.sortOrder })),
        [
          { roleName: '工程全栈', sortOrder: 10 },
          { roleName: '算法全栈', sortOrder: 20 },
          { roleName: '项目验收', sortOrder: 30 },
        ],
      );

      assert.equal(agentsRepo.deleteRoleTemplate('项目验收'), true);
      runMigrations(db);
      const afterRestart = agentsRepo.getTemplates();
      assert.equal(afterRestart.roleTemplates.some((t) => t.roleName === '项目验收'), false);
      assert.equal(afterRestart.roleTemplates.length, 2);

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
});
