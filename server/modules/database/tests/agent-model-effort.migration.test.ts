import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';

import { runMigrations } from '@/modules/database/migrations.js';
import { createWorkbenchAgentsRepository } from '@/modules/database/repositories/agents.db.js';
import { INIT_SCHEMA_SQL } from '@/modules/database/schema.js';

describe('database migration: v3.4.2 workbench_agents model & reasoning_effort columns', () => {
  it('idempotently adds nullable model and reasoning_effort columns and preserves legacy rows as NULL', () => {
    const db = new Database(':memory:');
    try {
      db.exec(INIT_SCHEMA_SQL);
      db.exec('DROP TABLE IF EXISTS workbench_agents;');
      db.exec(`
        CREATE TABLE workbench_agents (
          id TEXT PRIMARY KEY NOT NULL,
          node_id TEXT NOT NULL DEFAULT 'node-local-test',
          name TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT '工程全栈',
          provider TEXT NOT NULL DEFAULT 'codex',
          session_id TEXT,
          avatar_pokemon_id INTEGER,
          workspace_dir TEXT NOT NULL DEFAULT '',
          launch_cwd TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'active',
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO workbench_agents (id, node_id, name, role, provider)
        VALUES ('legacy-worker', 'node-local-test', '历史员工', '工程全栈', 'codex');
      `);

      // Running migrations twice must be strictly idempotent
      runMigrations(db);
      runMigrations(db);

      const cols = (db.prepare('PRAGMA table_info(workbench_agents)').all() as Array<{ name: string }>).map(
        (c) => c.name,
      );
      assert.ok(cols.includes('model'));
      assert.ok(cols.includes('reasoning_effort'));

      const repo = createWorkbenchAgentsRepository(() => db);
      const legacy = repo.getAgent('legacy-worker');
      assert.ok(legacy);
      assert.equal(legacy.model, null);
      assert.equal(legacy.reasoningEffort, null);

      const updated = repo.updateAgent('legacy-worker', {
        model: 'gpt-6.3-astra',
        reasoningEffort: 'high',
      });
      assert.equal(updated?.model, 'gpt-6.3-astra');
      assert.equal(updated?.reasoningEffort, 'high');

      // Empty string resets back to NULL
      const cleared = repo.updateAgent('legacy-worker', {
        model: '',
        reasoningEffort: null,
      });
      assert.equal(cleared?.model, null);
      assert.equal(cleared?.reasoningEffort, null);
    } finally {
      db.close();
    }
  });
});
