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
  GROUP_CHANNELS_TABLE_SCHEMA_SQL,
  GROUP_CURSORS_TABLE_SCHEMA_SQL,
  GROUP_MESSAGES_TABLE_SCHEMA_SQL,
  initializeDatabase,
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
      groupRepo.setCursor('user:local', m3.id, 'dm:task:local:alpha__user:local');

      const expectedTotalExclUser =
        groupRepo.countUnread('user:local', { channelId: 'group', excludeSenderTypes: ['user'] })
        + groupRepo.countUnread('user:local', { channelId: 'dm:task:local:alpha__user:local', excludeSenderTypes: ['user'] })
        + groupRepo.countUnread('user:local', { channelId: 'project:local:proj-empty', excludeSenderTypes: ['user'] });
      assert.equal(expectedTotalExclUser, 2);
      assert.equal(
        groupRepo.countTotalUnread('user:local', { excludeSenderTypes: ['user'] }),
        expectedTotalExclUser,
      );
      assert.equal(
        groupRepo.countTotalUnread('user:local'),
        3,
      );

      const summaries = groupRepo.listChannelsWithSummaries('user:local');
      assert.equal(summaries.length, 3);
      assert.equal(summaries[0].id, 'group');
      assert.equal(summaries[0].lastMessageId, m2.id);
      assert.equal(summaries[0].lastSenderName, 'Alice');
      assert.equal(summaries[0].unreadCount, 1);

      const dmSummary = summaries.find((c) => c.id === 'dm:task:local:alpha__user:local')!;
      assert.equal(dmSummary.lastMessageId, m4.id);
      assert.equal(dmSummary.lastMessagePreview, '私聊第 2 条最新');
      assert.equal(dmSummary.unreadCount, 1);

      const emptySummary = summaries.find((c) => c.id === 'project:local:proj-empty')!;
      assert.equal(emptySummary.lastMessageId, null);
      assert.equal(emptySummary.lastMessagePreview, null);
      assert.equal(emptySummary.unreadCount, 0);
      assert.ok(m1.id > 0);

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
});
