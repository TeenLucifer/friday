import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import Database from 'better-sqlite3';

import {
  listBusyAgySessions,
  parseAgyTimestamp,
  parseAgyWorkspacePath,
} from '@/modules/providers/list/agy/agy-session-synchronizer.provider.js';

test('parseAgyWorkspacePath converts Windows and POSIX file URIs into filesystem paths', () => {
  const winPath = parseAgyWorkspacePath('["file:///D:/workbench"]');
  assert.ok(winPath && /D:[\\/]workbench/i.test(winPath));
  assert.equal(parseAgyWorkspacePath('[]'), null);
  assert.equal(parseAgyWorkspacePath('not-json'), null);
});

test('parseAgyTimestamp parses AGY SQLite timestamps into ISO UTC strings', () => {
  const iso = parseAgyTimestamp('2026-12-01 12:58:28.0482246+00:00');
  assert.equal(iso, '2026-12-01T12:58:28.048Z');
  assert.equal(parseAgyTimestamp(''), undefined);
});

test('listBusyAgySessions returns only top-level active non-killed AGY conversations', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sync-test-'));
  const dbPath = path.join(tmpDir, 'conversation_summaries.db');
  const db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        workspace_uris TEXT,
        status TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER,
        killed INTEGER,
        last_modified_time TEXT,
        last_user_input_time TEXT
      );
    `);
    const insert = db.prepare(`
      INSERT INTO conversation_summaries
      (conversation_id, title, preview, workspace_uris, status, parent_conversation_id, nesting_depth, killed, last_modified_time, last_user_input_time)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insert.run('top-running', 'Kanban', '', '["file:///D:/workbench"]', 'CASCADE_RUN_STATUS_RUNNING', '', 0, 0, '2026-12-01 12:58:28+00:00', '2026-12-01 12:00:00+00:00');
    insert.run('top-idle', 'Idle', '', '["file:///D:/workbench"]', 'CASCADE_RUN_STATUS_IDLE', '', 0, 0, '2026-12-01 12:58:28+00:00', '2026-12-01 12:00:00+00:00');
    insert.run('child-running', '', '', '["file:///D:/workbench"]', 'CASCADE_RUN_STATUS_RUNNING', 'top-running', 1, 0, '2026-12-01 12:58:28+00:00', '2026-12-01 12:00:00+00:00');
    insert.run('killed-running', 'Killed', '', '["file:///D:/workbench"]', 'CASCADE_RUN_STATUS_RUNNING', '', 0, 1, '2026-12-01 12:58:28+00:00', '2026-12-01 12:00:00+00:00');
  } finally {
    db.close();
  }

  try {
    const busy = listBusyAgySessions(dbPath);
    assert.equal(busy.length, 1);
    assert.equal(busy[0].sessionId, 'top-running');
    assert.equal(busy[0].provider, 'agy');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
