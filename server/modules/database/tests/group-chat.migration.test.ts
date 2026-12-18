import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';

import {
  computeDeterministicProjectChannelId,
  USER_GLOBAL_ID,
} from '@shared/sync-contract.js';
import { migrateV210ToV300 } from '@/modules/database/migrate-v2-to-v3.js';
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
      repo.setCursor('user:global', inserted.message.sortKey, 'project:local:adas-development');
      repo.setCursor('owner:_friday', inserted.message.sortKey, 'project:local:adas-development');
      const nowIso = new Date().toISOString();
      db.prepare(`
        INSERT INTO im_channel_bindings (
          platform, friday_channel_id, friday_channel_title, friday_channel_kind,
          external_chat_id, external_chat_name, sync_mode, enabled, created_at, updated_at
        ) VALUES ('feishu', ?, ?, ?, ?, ?, 'all', 1, ?, ?)
      `).run(
        'project:local:adas-development',
        'ADAS 开发 · 项目群',
        'project',
        'oc_feishu_adas',
        'ADAS 开发',
        nowIso,
        nowIso,
      );
      imRepo.updateSettings({ p2pTargetChannelId: 'project:local:adas-development' });

      // Atomically migrate legacy `project:local:adas-development` to deterministic `project:<uuidv5>` via v2.10 -> v3.0.0 migration.
      const selfPeerId = 'node-peer-mig-test';
      const uuidChannelId = computeDeterministicProjectChannelId(selfPeerId, 'adas-development');
      migrateV210ToV300({ db, selfPeerId, selfDisplayName: 'TestNode', selfPlatform: 'darwin' });

      // Old ID gone; new UUID ID resolves via both getChannelById and findProjectChannel.
      assert.equal(repo.getChannelById('project:local:adas-development'), null);
      const foundByRef = repo.findProjectChannel(selfPeerId, 'adas-development');
      assert.equal(foundByRef?.id, uuidChannelId);
      assert.equal(foundByRef?.avatar, 'badge:thunder');
      assert.equal(foundByRef?.projectNodeId, selfPeerId);
      assert.equal(foundByRef?.projectId, 'adas-development');

      // Messages, cursors, IM binding, and P2P target all migrated cleanly.
      const migratedMsgs = repo.listMessages({ channelId: uuidChannelId });
      assert.equal(migratedMsgs.messages.length, 1);
      assert.equal(migratedMsgs.messages[0].msgUid, 'msg-adas-pre-uuid-1');
      assert.equal(repo.getCursor(USER_GLOBAL_ID, uuidChannelId).lastReadSortKey, inserted.message.sortKey);
      assert.equal(repo.getCursor('owner:_friday', uuidChannelId).lastReadSortKey, inserted.message.sortKey);
      assert.equal(repo.getCursor(USER_GLOBAL_ID, 'project:local:adas-development').lastReadSortKey, '');

      const migratedBinding = imRepo.listBindings('feishu').find((b) => b.externalChatId === 'oc_feishu_adas');
      assert.equal(migratedBinding?.fridayChannelId, uuidChannelId);
      assert.equal(imRepo.getSettings('feishu').p2pTargetChannelId, uuidChannelId);
    } finally {
      db.close();
    }
  });

  it('consolidates legacy dm:session:* and dm:task:* channels into canonical dm:agent:* channels idempotently', () => {
    const db = new Database(':memory:');
    try {
      db.exec(INIT_SCHEMA_SQL);
      runMigrations(db);

      // Seed local agents in `workbench_agents`
      db.prepare(`
        INSERT INTO workbench_agents (
          id, node_id, name, is_coordinator, provider, session_id, avatar_pokemon_id, status
        ) VALUES
          ('friday-high', 'local', '阿尔宙斯', 1, 'agy', 'sid-friday-new', 493, 'active'),
          ('worker-1', 'local', '工程 1 号', 0, 'agy', 'sid-worker-1', 7, 'active')
      `).run();

      // 1. Two historical session-keyed DMs for the SAME coordinator (`friday-high`) with user:local
      const oldDm1 = 'dm:session:local:_friday:sid-friday-old__user:local';
      const oldDm2 = 'dm:session:local:_friday:sid-friday-new__user:local';
      db.prepare(`
        INSERT INTO group_channels (id, kind, title, participants_json, created_at, updated_at)
        VALUES
          (?, 'dm', '我 ↔ 星期五 · high', ?, '2026-12-09T08:00:00.000Z', '2026-12-09T09:00:00.000Z'),
          (?, 'dm', '我 ↔ 阿尔宙斯', ?, '2026-12-10T08:00:00.000Z', '2026-12-10T09:00:00.000Z')
      `).run(
        oldDm1,
        JSON.stringify([
          { key: 'user:local', kind: 'user', nodeId: 'local', label: '我' },
          { key: 'session:local:_friday:sid-friday-old', kind: 'session', nodeId: 'local', taskId: '_friday', sessionId: 'sid-friday-old', label: '星期五 · high' },
        ]),
        oldDm2,
        JSON.stringify([
          { key: 'user:local', kind: 'user', nodeId: 'local', label: '我' },
          { key: 'session:local:_friday:sid-friday-new', kind: 'session', nodeId: 'local', taskId: '_friday', sessionId: 'sid-friday-new', agentId: 'friday-high', label: '阿尔宙斯' },
        ]),
      );

      // 2. Agent-to-agent legacy DM (`session:...__task:local:_friday`)
      const oldAgentDm = 'dm:session:local:task-management:sid-worker-1__task:local:_friday';
      db.prepare(`
        INSERT INTO group_channels (id, kind, title, participants_json, created_at, updated_at)
        VALUES (?, 'dm', '星期五 ↔ 工程 1 号', ?, '2026-12-09T10:00:00.000Z', '2026-12-09T11:00:00.000Z')
      `).run(
        oldAgentDm,
        JSON.stringify([
          { key: 'task:local:_friday', kind: 'owner', nodeId: 'local', taskId: '_friday', label: '星期五' },
          { key: 'session:local:task-management:sid-worker-1', kind: 'session', nodeId: 'local', taskId: 'task-management', sessionId: 'sid-worker-1', label: '工程 1 号' },
        ]),
      );

      // 3. Unresolvable session DM (no matching agent anywhere) must remain untouched
      const orphanDm = 'dm:session:node-offline:mystery-task:mystery-sid__user:local';
      db.prepare(`
        INSERT INTO group_channels (id, kind, title, participants_json, created_at, updated_at)
        VALUES (?, 'dm', '我 ↔ 神秘人', ?, '2026-12-09T12:00:00.000Z', '2026-12-09T12:00:00.000Z')
      `).run(
        orphanDm,
        JSON.stringify([
          { key: 'user:local', kind: 'user', nodeId: 'local', label: '我' },
          { key: 'session:node-offline:mystery-task:mystery-sid', kind: 'session', nodeId: 'node-offline', taskId: 'mystery-task', sessionId: 'mystery-sid', label: '神秘人' },
        ]),
      );

      // Seed messages across both legacy user-DM channels and the agent-to-agent DM
      const insertMsg = db.prepare(`
        INSERT INTO group_messages (msg_uid, channel_id, sender_type, sender_name, node_id, task_id, agent_id, session_id, kind, content)
        VALUES (?, ?, ?, ?, 'local', ?, ?, ?, 'chat', ?)
      `);
      const m1 = Number(insertMsg.run('u-m1', oldDm1, 'owner', '星期五 · high', '_friday', 'friday-high', 'sid-friday-old', '早上旧会话消息').lastInsertRowid);
      const m2 = Number(insertMsg.run('u-m2', oldDm2, 'owner', '阿尔宙斯', '_friday', 'friday-high', 'sid-friday-new', '下午新会话消息').lastInsertRowid);
      const m3 = Number(insertMsg.run('u-m3', oldAgentDm, 'member', '工程 1 号', 'task-management', 'worker-1', 'sid-worker-1', '内部单聊消息').lastInsertRowid);

      // Seed cursors on both old channels to verify MAX(last_message_id) merge
      db.prepare('INSERT INTO group_cursors (reader_id, last_message_id, updated_at) VALUES (?, ?, ?)').run(
        `user:local@${oldDm1}`,
        m1,
        '2026-12-09T09:00:00.000Z',
      );
      db.prepare('INSERT INTO group_cursors (reader_id, last_message_id, updated_at) VALUES (?, ?, ?)').run(
        `user:local@${oldDm2}`,
        m2,
        '2026-12-10T09:00:00.000Z',
      );

      // Seed IM channel binding & P2P setting referencing oldDm1
      const imRepo = createImBridgeRepository(() => db);
      const legacyBindingTs = new Date().toISOString();
      db.prepare(`
        INSERT INTO im_channel_bindings (
          platform, friday_channel_id, friday_channel_title, friday_channel_kind,
          external_chat_id, external_chat_name, sync_mode, enabled, created_at, updated_at
        ) VALUES ('feishu', ?, ?, ?, ?, ?, 'all', 1, ?, ?)
      `).run(oldDm1, 'DM Legacy', 'dm', 'oc_dm_legacy_1', 'DM Legacy', legacyBindingTs, legacyBindingTs);
      imRepo.updateSettings({ p2pTargetChannelId: oldDm1 });

      // Run migration!
      runMigrations(db);

      const canonicalUserDm = 'dm:agent:local:friday-high__user:local';
      const canonicalAgentDm = 'dm:agent:local:friday-high__agent:local:worker-1';
      const repo = createGroupChatRepository(() => db);

      assert.equal(repo.getChannelById(oldDm1), null);
      assert.equal(repo.getChannelById(oldDm2), null);
      assert.equal(repo.getChannelById(oldAgentDm), null);
      assert.ok(repo.getChannelById(orphanDm));

      const mergedUserDm = repo.getChannelById(canonicalUserDm);
      assert.ok(mergedUserDm);
      assert.equal(mergedUserDm.createdAt, '2026-12-09T08:00:00.000Z');
      assert.equal(mergedUserDm.updatedAt, '2026-12-10T09:00:00.000Z');
      assert.ok(
        mergedUserDm.participants.some(
          (p) => p.key === 'agent:local:friday-high' && p.agentId === 'friday-high' && p.sessionId === undefined,
        ),
      );

      const mergedUserMsgs = repo.listMessages({ channelId: canonicalUserDm, limit: 10 }).messages;
      assert.equal(mergedUserMsgs.length, 2);
      assert.deepEqual(mergedUserMsgs.map((m) => m.msgUid), ['u-m1', 'u-m2']);
      assert.equal(
        (db.prepare('SELECT last_message_id FROM group_cursors WHERE reader_id = ?').get(`user:local@${canonicalUserDm}`) as { last_message_id: number } | undefined)?.last_message_id,
        m2,
      );

      const migratedAgentDm = repo.getChannelById(canonicalAgentDm);
      assert.ok(migratedAgentDm);
      const agentDmMsgs = repo.listMessages({ channelId: canonicalAgentDm, limit: 10 }).messages;
      assert.equal(agentDmMsgs.length, 1);
      assert.equal(agentDmMsgs[0].msgUid, 'u-m3');

      // IM binding & P2P setting migrated cleanly
      const binding = imRepo.listBindings('feishu').find((b) => b.externalChatId === 'oc_dm_legacy_1');
      assert.equal(binding?.fridayChannelId, canonicalUserDm);
      assert.equal(imRepo.getSettings('feishu').p2pTargetChannelId, canonicalUserDm);

      // Second run is strictly idempotent
      runMigrations(db);
      assert.equal(repo.listMessages({ channelId: canonicalUserDm, limit: 10 }).messages.length, 2);
      assert.equal(
        (db.prepare('SELECT last_message_id FROM group_cursors WHERE reader_id = ?').get(`user:local@${canonicalUserDm}`) as { last_message_id: number } | undefined)?.last_message_id,
        m2,
      );
    } finally {
      db.close();
    }
  });

  it('refuses to merge a local:_friday legacy DM into the local coordinator when all channel messages originated from remote nodes', () => {
    const db = new Database(':memory:');
    try {
      db.exec(INIT_SCHEMA_SQL);
      runMigrations(db);

      // Seed local coordinator (`win-friday`, role `总控`, node_id='local')
      db.prepare(`
        INSERT INTO workbench_agents (
          id, node_id, name, is_coordinator, provider, session_id, avatar_pokemon_id, status
        ) VALUES
          ('win-friday', 'local', '固拉多', 1, 'agy', 'sid-win-coord', 383, 'active')
      `).run();

      // 1. Misattributed legacy DM claiming `session:local:_friday:...` whose messages ALL came from remote node `node-mac`
      const remoteOnlyDm = 'dm:session:local:_friday:sid-mac-legacy__user:local';
      db.prepare(`
        INSERT INTO group_channels (id, kind, title, participants_json, created_at, updated_at)
        VALUES (?, 'dm', '我 ↔ 阿尔宙斯', ?, '2026-12-08T08:00:00.000Z', '2026-12-09T09:00:00.000Z')
      `).run(
        remoteOnlyDm,
        JSON.stringify([
          { key: 'user:local', kind: 'user', nodeId: 'local', label: '我' },
          {
            key: 'session:local:_friday:sid-mac-legacy',
            kind: 'session',
            nodeId: 'local',
            taskId: '_friday',
            sessionId: 'sid-mac-legacy',
            label: '星期五 · high',
          },
        ]),
      );

      db.prepare(`
        INSERT INTO group_messages (msg_uid, channel_id, sender_type, sender_name, node_id, task_id, session_id, kind, content)
        VALUES
          ('remote-origin-1', ?, 'owner', '阿尔宙斯', 'node-mac-1', '_friday', 'sid-mac-legacy', 'chat', 'Mac 端历史回复 1'),
          ('remote-origin-2', ?, 'user', '黄皮耗子', 'node-mac-1', NULL, NULL, 'chat', 'Mac 端历史提问 2')
      `).run(remoteOnlyDm, remoteOnlyDm);

      // 2. Genuine local legacy DM (`task:local:_friday`) with at least one `local` message MUST still migrate
      const localOriginDm = 'dm:task:local:_friday__user:local';
      db.prepare(`
        INSERT INTO group_channels (id, kind, title, participants_json, created_at, updated_at)
        VALUES (?, 'dm', '我 ↔ 固拉多', ?, '2026-12-09T10:00:00.000Z', '2026-12-09T10:05:00.000Z')
      `).run(
        localOriginDm,
        JSON.stringify([
          { key: 'user:local', kind: 'user', nodeId: 'local', label: '我' },
          { key: 'task:local:_friday', kind: 'owner', nodeId: 'local', taskId: '_friday', label: '固拉多' },
        ]),
      );
      db.prepare(`
        INSERT INTO group_messages (msg_uid, channel_id, sender_type, sender_name, node_id, task_id, kind, content)
        VALUES ('local-origin-1', ?, 'user', '黄皮耗子', ' local ', NULL, 'chat', '本机单聊消息')
      `).run(localOriginDm);

      // Run migration!
      runMigrations(db);

      const repo = createGroupChatRepository(() => db);
      const canonicalWinDm = 'dm:agent:local:win-friday__user:local';

      // Remote-only legacy DM must remain untouched and NOT be merged into `win-friday`
      assert.ok(repo.getChannelById(remoteOnlyDm), 'remote-only _friday legacy DM must not merge into local coordinator');
      const remoteOnlyMsgs = repo.listMessages({ channelId: remoteOnlyDm, limit: 10 }).messages;
      assert.deepEqual(remoteOnlyMsgs.map((m) => m.msgUid), ['remote-origin-1', 'remote-origin-2']);

      // Genuine local DM migrated cleanly without absorbing any remote-only messages
      assert.equal(repo.getChannelById(localOriginDm), null);
      assert.ok(repo.getChannelById(canonicalWinDm));
      const canonicalMsgs = repo.listMessages({ channelId: canonicalWinDm, limit: 10 }).messages;
      assert.deepEqual(canonicalMsgs.map((m) => m.msgUid), ['local-origin-1']);
    } finally {
      db.close();
    }
  });
});
