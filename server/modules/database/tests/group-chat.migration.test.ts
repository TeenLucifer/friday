import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';

import { runMigrations } from '@/modules/database/migrations.js';
import { createGroupChatRepository } from '@/modules/database/repositories/group-chat.db.js';
import { createImBridgeRepository } from '@/modules/database/repositories/im-bridge.db.js';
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

  it('migrates group_channels with project_node_id/project_id backfill, supports findProjectChannel, preserves metadata on upsertChannel, and atomically renames channel IDs across tables', () => {
    const db = new Database(':memory:');
    try {
      db.exec(INIT_SCHEMA_SQL);
      // Revert group_channels to pre-project-ref legacy schema (without project_node_id / project_id).
      db.exec(`
        DROP TABLE IF EXISTS group_channels;
        CREATE TABLE group_channels (
          id TEXT PRIMARY KEY NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('group', 'dm')),
          title TEXT NOT NULL,
          avatar TEXT,
          participants_json TEXT NOT NULL DEFAULT '[]',
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
      `);

      db.prepare(`
        INSERT INTO group_channels (id, kind, title, avatar, participants_json)
        VALUES
          ('group', 'group', '总工作群', NULL, '[]'),
          ('project:local:adas-development', 'group', 'ADAS 开发 · 项目群', 'badge:thunder', '[]'),
          ('project:node-win:ai-img', 'group', 'ai出图项目 · 项目群', 'badge:rainbow', '[]')
      `).run();

      // Re-run INIT_SCHEMA_SQL + runMigrations twice to verify safe upgrade and idempotency.
      db.exec(INIT_SCHEMA_SQL);
      runMigrations(db);
      db.exec(INIT_SCHEMA_SQL);
      runMigrations(db);

      const repo = createGroupChatRepository(() => db);
      const imRepo = createImBridgeRepository(() => db);

      const adasBefore = repo.getChannelById('project:local:adas-development');
      assert.equal(adasBefore?.projectNodeId, 'local');
      assert.equal(adasBefore?.projectId, 'adas-development');

      const winImg = repo.findProjectChannel('node-win', 'ai-img');
      assert.equal(winImg?.id, 'project:node-win:ai-img');
      assert.equal(winImg?.projectNodeId, 'node-win');
      assert.equal(winImg?.projectId, 'ai-img');

      // upsertChannel preserves existing projectNodeId/projectId when omitted in subsequent updates.
      const updatedAdas = repo.upsertChannel({
        id: 'project:local:adas-development',
        kind: 'group',
        title: 'ADAS 开发 · 项目群（新版）',
      });
      assert.equal(updatedAdas.created, false);
      assert.equal(updatedAdas.channel.projectNodeId, 'local');
      assert.equal(updatedAdas.channel.projectId, 'adas-development');

      // Seed message, cursors, Feishu binding, and P2P target pointing at legacy channel ID.
      const inserted = repo.insertMessage({
        msgUid: 'msg-adas-pre-uuid-1',
        channelId: 'project:local:adas-development',
        senderType: 'member',
        senderName: 'ADAS PM',
        kind: 'chat',
        content: '迁移前消息',
      });
      repo.setCursor('user:local', inserted.message.id, 'project:local:adas-development');
      repo.setCursor('owner:_friday', inserted.message.id, 'project:local:adas-development');
      imRepo.createBinding({
        fridayChannelId: 'project:local:adas-development',
        fridayChannelTitle: 'ADAS 开发 · 项目群',
        fridayChannelKind: 'project',
        externalChatId: 'oc_feishu_adas',
        externalChatName: 'ADAS 开发',
      });
      imRepo.updateSettings({ p2pTargetChannelId: 'project:local:adas-development' });

      // Atomically rename to immutable `project:<uuid>`.
      const uuidChannelId = 'project:11111111-2222-3333-4444-555555555555';
      const renamed = repo.renameChannelId('project:local:adas-development', uuidChannelId, {
        projectNodeId: 'local',
        projectId: 'adas-development',
      });
      assert.equal(renamed, true);

      // Old ID gone; new UUID ID resolves via both getChannelById and findProjectChannel.
      assert.equal(repo.getChannelById('project:local:adas-development'), null);
      const foundByRef = repo.findProjectChannel('local', 'adas-development');
      assert.equal(foundByRef?.id, uuidChannelId);
      assert.equal(foundByRef?.avatar, 'badge:thunder');
      assert.equal(foundByRef?.projectNodeId, 'local');
      assert.equal(foundByRef?.projectId, 'adas-development');

      // Messages, cursors, IM binding, and P2P target all migrated cleanly.
      const migratedMsgs = repo.listMessages({ channelId: uuidChannelId });
      assert.equal(migratedMsgs.messages.length, 1);
      assert.equal(migratedMsgs.messages[0].msgUid, 'msg-adas-pre-uuid-1');
      assert.equal(repo.getCursor('user:local', uuidChannelId).lastMessageId, inserted.message.id);
      assert.equal(repo.getCursor('owner:_friday', uuidChannelId).lastMessageId, inserted.message.id);
      assert.equal(repo.getCursor('user:local', 'project:local:adas-development').lastMessageId, 0);

      const migratedBinding = imRepo.getBindingByExternalChatId('oc_feishu_adas');
      assert.equal(migratedBinding?.fridayChannelId, uuidChannelId);
      assert.equal(imRepo.getSettings('feishu').p2pTargetChannelId, uuidChannelId);
    } finally {
      db.close();
    }
  });
});
