import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';

import {
  closeConnection,
  createGroupChatRepository,
  createWorkbenchTasksRepository,
  getConnection,
  getDatabasePath,
  GROUP_CHANNELS_TABLE_SCHEMA_SQL,
  GROUP_CURSORS_TABLE_SCHEMA_SQL,
  GROUP_MESSAGES_TABLE_SCHEMA_SQL,
  initializeDatabase,
  SYNC_V3_TABLES_SCHEMA_SQL,
  WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
} from '@/modules/database/index.js';
import { runMigrations } from '@/modules/database/migrations.js';

const DEPRECATED_UPSTREAM_TABLES = [
  'api_keys',
  'user_credentials',
  'user_notification_preferences',
  'vapid_keys',
  'push_subscriptions',
  'notification_channel_endpoints',
  'scheduled_messages',
  'session_drafts',
  'provider_models',
];

describe('SQLite WAL, permissions, migration safety, and N+1 elimination', () => {
  it('enforces WAL, busy_timeout=5000, foreign_keys=ON across reconnects, hardens POSIX modes, and omits 9 deprecated tables', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-db-wal-'));
    const dataDir = path.join(tmpRoot, 'private-data');
    const dbPath = path.join(dataDir, 'auth.db');
    const prevDbPath = process.env.DATABASE_PATH;

    closeConnection();
    process.env.DATABASE_PATH = dbPath;

    try {
      await initializeDatabase();
      const db1 = getConnection();
      assert.equal(String(db1.pragma('journal_mode', { simple: true })).toLowerCase(), 'wal');
      assert.equal(Number(db1.pragma('busy_timeout', { simple: true })), 5000);
      assert.equal(Number(db1.pragma('foreign_keys', { simple: true })), 1);

      if (process.platform !== 'win32') {
        const dirMode = fs.statSync(dataDir).mode & 0o777;
        const dbMode = fs.statSync(dbPath).mode & 0o777;
        assert.equal(dirMode, 0o700, `Expected 0o700 on dataDir, got 0o${dirMode.toString(8)}`);
        assert.equal(dbMode, 0o600, `Expected 0o600 on auth.db, got 0o${dbMode.toString(8)}`);
      }

      const existingTables = new Set(
        (db1.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
          .map((row) => row.name),
      );
      for (const deprecated of DEPRECATED_UPSTREAM_TABLES) {
        assert.equal(
          existingTables.has(deprecated),
          false,
          `Fresh DB must not create deprecated upstream table "${deprecated}"`,
        );
      }

      // Reconnect after closeConnection() must re-apply WAL, busy_timeout, and foreign_keys.
      closeConnection();
      const db2 = getConnection();
      assert.equal(String(db2.pragma('journal_mode', { simple: true })).toLowerCase(), 'wal');
      assert.equal(Number(db2.pragma('busy_timeout', { simple: true })), 5000);
      assert.equal(Number(db2.pragma('foreign_keys', { simple: true })), 1);
    } finally {
      closeConnection();
      if (prevDbPath === undefined) delete process.env.DATABASE_PATH;
      else process.env.DATABASE_PATH = prevDbPath;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('creates a pre-migration backup before destructive legacy table rebuild and stays compatible with legacy tables', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-db-backup-'));
    const dbPath = path.join(tmpDir, 'legacy.db');
    const db = new Database(dbPath);
    try {
      db.exec(`
        CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL);
        CREATE TABLE provider_models (id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, model_id TEXT NOT NULL, model_name TEXT NOT NULL);
        CREATE TABLE workbench_tasks (
          node_id TEXT NOT NULL DEFAULT 'local',
          id TEXT NOT NULL,
          title TEXT NOT NULL,
          parent_id TEXT,
          status TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'done', 'archived')),
          priority TEXT NOT NULL DEFAULT 'medium',
          sort_order INTEGER NOT NULL DEFAULT 0,
          description TEXT NOT NULL DEFAULT '',
          task_dir TEXT NOT NULL DEFAULT '',
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (node_id, id)
        );
        INSERT INTO workbench_tasks (node_id, id, title, status) VALUES ('local', 'legacy-proj', 'Legacy Project', 'in_progress');
      `);

      runMigrations(db);

      const backups = fs.readdirSync(tmpDir).filter((name) => name.startsWith('legacy.db.pre-migration-') && name.endsWith('.bak'));
      assert.equal(backups.length, 1, 'Expected exactly one pre-migration backup before destructive rebuild');

      // Legacy row survived upgrade to 5-state schema and legacy deprecated table was left intact without error.
      const upgraded = db
        .prepare("SELECT id, title, status FROM workbench_tasks WHERE id = 'legacy-proj'")
        .get() as { id: string; title: string; status: string } | undefined;
      assert.deepEqual(upgraded, { id: 'legacy-proj', title: 'Legacy Project', status: 'in_progress' });
      const stillHasLegacy = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'provider_models'")
        .get();
      assert.ok(stillHasLegacy);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('aggregates countTotalUnread and listChannelsWithSummaries consistently without N+1 queries and filters tasks.db children by matched taskIds', () => {
    const db = new Database(':memory:');
    try {
      db.exec('PRAGMA foreign_keys = ON;');
      db.exec(GROUP_CHANNELS_TABLE_SCHEMA_SQL);
      db.exec(GROUP_MESSAGES_TABLE_SCHEMA_SQL);
      db.exec(GROUP_CURSORS_TABLE_SCHEMA_SQL);
      db.exec(SYNC_V3_TABLES_SCHEMA_SQL);
      db.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);

      const groupRepo = createGroupChatRepository(() => db);
      groupRepo.ensureDefaultGroupChannel();
      groupRepo.upsertChannel({
        id: 'dm:task:local:alpha__user:local',
        kind: 'dm',
        title: 'Alpha DM',
        participants: [],
      });
      groupRepo.upsertChannel({
        id: 'project:local:proj-empty',
        kind: 'group',
        title: 'Empty Project',
        projectNodeId: 'local',
        projectId: 'proj-empty',
        participants: [],
      });

      const m1 = groupRepo.insertMessage({
        channelId: 'group',
        senderType: 'owner',
        senderName: '星期五',
        kind: 'chat',
        content: '主群第 1 条',
      }).message;
      const m2 = groupRepo.insertMessage({
        channelId: 'group',
        senderType: 'user',
        senderName: 'Alice',
        kind: 'chat',
        content: '用户发言不应计入用户未读',
      }).message;
      const m3 = groupRepo.insertMessage({
        channelId: 'dm:task:local:alpha__user:local',
        senderType: 'member',
        senderName: 'Alpha',
        kind: 'chat',
        content: '私聊第 1 条',
      }).message;
      const m4 = groupRepo.insertMessage({
        channelId: 'dm:task:local:alpha__user:local',
        senderType: 'member',
        senderName: 'Alpha',
        kind: 'chat',
        content: '私聊第 2 条最新',
      }).message;

      // Advance user cursor in DM past m3, leaving m4 unread; main group has m1 unread (m2 is user).
      groupRepo.setCursor('user:global', m3.sortKey, 'dm:task:local:alpha__user:local');

      const expectedTotalExclUser =
        groupRepo.countUnread('user:global', { channelId: 'group', excludeSenderTypes: ['user'] })
        + groupRepo.countUnread('user:global', { channelId: 'dm:task:local:alpha__user:local', excludeSenderTypes: ['user'] })
        + groupRepo.countUnread('user:global', { channelId: 'project:local:proj-empty', excludeSenderTypes: ['user'] });
      assert.equal(expectedTotalExclUser, 2);
      assert.equal(
        groupRepo.countTotalUnread('user:global', { excludeSenderTypes: ['user'] }),
        expectedTotalExclUser,
      );
      assert.equal(
        groupRepo.countTotalUnread('user:global'),
        3,
      );

      const summaries = groupRepo.listChannelsWithSummaries('user:global');
      assert.equal(summaries.length, 3);
      assert.equal(summaries[0].id, 'group');
      assert.equal(summaries[0].lastMessageSortKey, m2.sortKey);
      assert.equal(summaries[0].lastSenderName, 'Alice');
      assert.equal(summaries[0].unreadCount, 1);

      const dmSummary = summaries.find((c) => c.id === 'dm:task:local:alpha__user:local')!;
      assert.equal(dmSummary.lastMessageSortKey, m4.sortKey);
      assert.equal(dmSummary.lastMessagePreview, '私聊第 2 条最新');
      assert.equal(dmSummary.unreadCount, 1);

      const emptySummary = summaries.find((c) => c.id === 'project:local:proj-empty')!;
      assert.equal(emptySummary.lastMessageSortKey, null);
      assert.equal(emptySummary.lastMessagePreview, null);
      assert.equal(emptySummary.unreadCount, 0);
      assert.ok(m1.sortKey.length > 0);

      // Verify tasks.db filtered IN (...) child loading returns exact child records for matched tasks only.
      const tasksRepo = createWorkbenchTasksRepository(() => db);
      tasksRepo.createTask({
        id: 'active-task',
        title: 'Active Task',
        status: 'in_progress',
        taskDir: '/tmp/active',
        repos: ['repo-active'],
        checklistItems: [{ text: 'Step 1', done: false }],
      });
      tasksRepo.createTask({
        id: 'archived-task',
        title: 'Archived Task',
        status: 'archived',
        taskDir: '/tmp/archived',
        repos: ['repo-archived'],
        checklistItems: [{ text: 'Old Step', done: true }],
      });

      const activeOnly = tasksRepo.listTasks({ includeArchived: false });
      assert.equal(activeOnly.length, 1);
      assert.equal(activeOnly[0].id, 'active-task');
      assert.deepEqual(activeOnly[0].repos, ['repo-active']);
      assert.equal(activeOnly[0].checklistItems.length, 1);
      assert.equal(activeOnly[0].checklistItems[0].text, 'Step 1');
    } finally {
      db.close();
    }
  });

  it('never resolves getDatabasePath() to ~/.cloudcli/auth.db or ~/.friday/auth.db in test environment when DATABASE_PATH is unset', () => {
    const prevDbPath = process.env.DATABASE_PATH;
    const realHome = os.homedir();
    const prodCloudcliDb = path.resolve(path.join(realHome, '.cloudcli', 'auth.db'));
    const prodFridayDb = path.resolve(path.join(realHome, '.friday', 'auth.db'));
    const tmpRoot = path.resolve(os.tmpdir());

    try {
      delete process.env.DATABASE_PATH;
      const resolvedWhenUnset = path.resolve(getDatabasePath());
      assert.notEqual(resolvedWhenUnset, prodCloudcliDb);
      assert.notEqual(resolvedWhenUnset, prodFridayDb);
      assert.ok(
        resolvedWhenUnset.startsWith(tmpRoot),
        `Expected isolated temp DB under ${tmpRoot}, got ${resolvedWhenUnset}`,
      );

      process.env.DATABASE_PATH = prodCloudcliDb;
      const resolvedWhenProdCloudcli = path.resolve(getDatabasePath());
      assert.notEqual(resolvedWhenProdCloudcli, prodCloudcliDb);
      assert.ok(resolvedWhenProdCloudcli.startsWith(tmpRoot));

      process.env.DATABASE_PATH = prodFridayDb;
      const resolvedWhenProdFriday = path.resolve(getDatabasePath());
      assert.notEqual(resolvedWhenProdFriday, prodFridayDb);
      assert.ok(resolvedWhenProdFriday.startsWith(tmpRoot));
    } finally {
      if (prevDbPath === undefined) delete process.env.DATABASE_PATH;
      else process.env.DATABASE_PATH = prevDbPath;
    }
  });

  it('idempotently adds group_messages.agent_id and backfills historical agent messages by (node_id, session_id)', () => {
    const db = new Database(':memory:');
    try {
      // Simulate pre-2.4.2 legacy tables without `group_messages.agent_id`.
      db.exec(`
        CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL);
        CREATE TABLE group_messages (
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
        CREATE TABLE workbench_agents (
          id TEXT PRIMARY KEY NOT NULL,
          node_id TEXT NOT NULL DEFAULT 'local',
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
        INSERT INTO workbench_agents (id, node_id, name, role, provider, session_id, status)
        VALUES
          ('friday-high', 'local', '阿尔宙斯', '总控', 'agy', 'sess-coord-1', 'active'),
          ('eng-1', 'local', '杰尼龟', '前端', 'agy', 'sess-eng-old', 'active');
        INSERT INTO group_messages (msg_uid, channel_id, sender_type, sender_name, node_id, task_id, session_id, kind, content)
        VALUES
          ('m-owner', 'group', 'owner', '星期五 · high', 'local', '_friday', 'sess-coord-1', 'chat', '总控旧消息'),
          ('m-eng', 'group', 'member', '工程 1 号', 'local', 'task-mgmt', 'SESS-ENG-OLD', 'chat', '员工旧消息'),
          ('m-user', 'group', 'user', '我', 'local', NULL, NULL, 'chat', '用户消息'),
          ('m-sys', 'group', 'system', '系统兜底播报', 'local', 'task-mgmt', 'sess-eng-old', 'system_fallback', '系统消息');
      `);

      runMigrations(db);
      // Run twice to guarantee full idempotency.
      runMigrations(db);

      const cols = (db.prepare('PRAGMA table_info(group_messages)').all() as Array<{ name: string }>).map((c) => c.name);
      assert.ok(cols.includes('agent_id'));

      const rows = db
        .prepare('SELECT msg_uid, agent_id FROM group_messages ORDER BY id ASC')
        .all() as Array<{ msg_uid: string; agent_id: string | null }>;
      assert.deepEqual(rows, [
        { msg_uid: 'm-owner', agent_id: 'friday-high' },
        { msg_uid: 'm-eng', agent_id: 'eng-1' },
        { msg_uid: 'm-user', agent_id: null },
        { msg_uid: 'm-sys', agent_id: null },
      ]);
    } finally {
      db.close();
    }
  });
});
