import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';

import { runMigrations } from '@/modules/database/migrations.js';
import { createWorkbenchAgentsRepository } from '@/modules/database/repositories/agents.db.js';
import { INIT_SCHEMA_SQL } from '@/modules/database/schema.js';

describe('database migration: v3.3.0 agent_session_history & pending_handoff columns', () => {
  it('idempotently upgrades legacy workbench_agents and creates agent_session_history with index', () => {
    const db = new Database(':memory:');
    try {
      db.exec(INIT_SCHEMA_SQL);
      db.exec('DROP TABLE IF EXISTS agent_session_history;');
      db.exec('DROP TABLE IF EXISTS workbench_agents;');
      db.exec(`
        CREATE TABLE workbench_agents (
          id TEXT PRIMARY KEY NOT NULL,
          node_id TEXT NOT NULL DEFAULT 'node-local-test',
          name TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'general',
          provider TEXT NOT NULL DEFAULT 'agy',
          session_id TEXT,
          avatar_pokemon_id INTEGER,
          workspace_dir TEXT NOT NULL DEFAULT '',
          launch_cwd TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'active',
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO workbench_agents (id, node_id, name, role, provider, session_id)
        VALUES ('eng-legacy', 'node-local-test', '历史员工', '工程全栈', 'agy', 'sess-legacy-1');
      `);

      runMigrations(db);
      runMigrations(db);

      const agentCols = (db.prepare('PRAGMA table_info(workbench_agents)').all() as Array<{ name: string }>).map(
        (c) => c.name,
      );
      assert.ok(agentCols.includes('pending_handoff_path'));
      assert.ok(agentCols.includes('pending_handoff_attempts'));

      const historyTable = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_session_history'")
        .get() as { name?: string } | undefined;
      assert.equal(historyTable?.name, 'agent_session_history');

      const repo = createWorkbenchAgentsRepository(() => db);
      assert.deepEqual(repo.getPendingHandoff('eng-legacy'), {
        pendingHandoffPath: null,
        pendingHandoffAttempts: 0,
      });

      assert.equal(repo.setPendingHandoff('eng-legacy', '/tmp/handoff-1.md', 0), true);
      const firstConsume = repo.consumePendingHandoff('eng-legacy', 1);
      assert.deepEqual(firstConsume, {
        consumed: true,
        handoffPath: '/tmp/handoff-1.md',
        attempts: 1,
      });

      const secondConsume = repo.consumePendingHandoff('eng-legacy', 1);
      assert.deepEqual(secondConsume, {
        consumed: false,
        handoffPath: null,
        attempts: 1,
      });

      const inserted = repo.insertAgentSessionHistory({
        agentId: 'eng-legacy',
        nodeId: 'node-local-test',
        provider: 'agy',
        sessionId: 'sess-legacy-1',
        transcriptPath: '/tmp/transcript.jsonl',
        handoffPath: '/tmp/handoff-1.md',
        expTokens: 12345,
        switchReason: 'provider_switch',
      });
      assert.equal(inserted.expTokens, 12345);
      const listed = repo.listAgentSessionHistory({ agentId: 'eng-legacy', nodeId: 'node-local-test' });
      assert.equal(listed.length, 1);
      assert.equal(listed[0].sessionId, 'sess-legacy-1');
    } finally {
      db.close();
    }
  });
});
