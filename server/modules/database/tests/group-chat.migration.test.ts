import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';

import { runMigrations } from '@/modules/database/migrations.js';
import { createGroupChatRepository } from '@/modules/database/repositories/group-chat.db.js';
import { INIT_SCHEMA_SQL } from '@/modules/database/schema.js';

describe('group-chat SQLite migration from legacy schema', () => {
  it('migrates legacy group_messages (without channel_id) and preserves historical report rows read-only', () => {
    const db = new Database(':memory:');
    try {
      // Seed full base tables first, then revert group_* tables back to the legacy pre-DM layout.
      db.exec(INIT_SCHEMA_SQL);
      db.exec(`
        DROP TABLE IF EXISTS group_channels;
        DROP TABLE IF EXISTS group_messages;
        CREATE TABLE group_messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          msg_uid TEXT NOT NULL UNIQUE,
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
          mentions_json TEXT NOT NULL DEFAULT '[]',
          needs_user_attention INTEGER NOT NULL DEFAULT 0,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
      `);

      db.prepare(`
        INSERT INTO group_messages (
          msg_uid, sender_type, sender_name, task_id, kind, background, conclusion, content
        ) VALUES ('legacy-report-1', 'member', 'OldTask', 'old-task', 'report', '旧背景', '旧结论', '**背景**：旧背景')
      `).run();

      // Run full INIT_SCHEMA_SQL + runMigrations twice to verify smooth upgrade & idempotency.
      db.exec(INIT_SCHEMA_SQL);
      runMigrations(db);
      db.exec(INIT_SCHEMA_SQL);
      runMigrations(db);

      const repo = createGroupChatRepository(() => db);
      const mainChannel = repo.getChannelById('group');
      assert.ok(mainChannel);
      assert.equal(mainChannel.kind, 'group');
      assert.equal(mainChannel.title, '总工作群');

      const listed = repo.listMessages({ channelId: 'group', limit: 10 });
      assert.equal(listed.messages.length, 1);
      assert.equal(listed.messages[0].msgUid, 'legacy-report-1');
      assert.equal(listed.messages[0].channelId, 'group');
      assert.equal(listed.messages[0].kind, 'report');
      assert.equal(listed.messages[0].background, '旧背景');
      assert.equal(listed.messages[0].conclusion, '旧结论');
      assert.deepEqual(listed.messages[0].attachments, []);

      // Verify newly migrated `attachments_json` column persists structured image & file attachments cleanly.
      const inserted = repo.insertMessage({
        msgUid: 'post-migration-att-1',
        channelId: 'group',
        senderType: 'member',
        senderName: 'Worker',
        kind: 'chat',
        content: '附带截图和代码文件',
        artifacts: ['tasks/demo/shot.png', 'server/index.ts'],
        attachments: [
          {
            kind: 'image',
            filename: '1234-abcd-shot.png',
            url: '/api/assets/images/1234-abcd-shot.png',
            name: 'shot.png',
            nodeId: 'local',
            originalPath: '/workbench/tasks/demo/shot.png',
          },
          {
            kind: 'file',
            nodeId: 'node-win-1',
            path: 'D:/work/app.py',
            name: 'app.py',
          },
        ],
      });
      assert.equal(inserted.deduplicated, false);
      assert.deepEqual(inserted.message.attachments, [
        {
          kind: 'image',
          filename: '1234-abcd-shot.png',
          url: '/api/assets/images/1234-abcd-shot.png',
          name: 'shot.png',
          nodeId: 'local',
          originalPath: '/workbench/tasks/demo/shot.png',
        },
        {
          kind: 'file',
          nodeId: 'node-win-1',
          path: 'D:/work/app.py',
          name: 'app.py',
        },
      ]);
    } finally {
      db.close();
    }
  });
});
