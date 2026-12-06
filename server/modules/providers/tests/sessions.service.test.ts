import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'sessions-service-db-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('provider session id returns the mapped native id', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-session-id', 'codex', '/tmp/session-id-copy-project');
    sessionsDb.assignProviderSessionId('app-session-id', 'codex-native-session-id');

    assert.equal(sessionsService.getProviderSessionId('app-session-id'), 'codex-native-session-id');
  });
});

test('app session names use at most four whole words from the initial message', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    const created = sessionsService.createAppSession(
      'claude',
      '/tmp/session-title-project',
      'Investigate why production builds fail on Linux arm64',
    );
    assert.equal(created.sessionName, 'Investigate why production builds');
  });
});

test('rename, archive, restore, and force-delete session lifecycle', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'sessions-delete-file-'));
    const transcriptPath = path.join(tempDir, 'transcript.jsonl');
    await writeFile(transcriptPath, '{"type":"user"}\n', 'utf8');

    try {
      sessionsDb.createSession(
        'sess-life-1',
        'claude',
        '/tmp/lifecycle-proj',
        'Initial Name',
        undefined,
        undefined,
        transcriptPath,
      );

      const renamed = sessionsService.renameSessionById('sess-life-1', 'Renamed Session');
      assert.equal(renamed.summary, 'Renamed Session');
      assert.equal(sessionsService.getSessionDetailsById('sess-life-1').summary, 'Renamed Session');

      const archived = await sessionsService.deleteOrArchiveSessionById('sess-life-1', { force: false });
      assert.equal(archived.action, 'archived');
      assert.equal(sessionsService.listArchivedSessions().some((s) => s.sessionId === 'sess-life-1'), true);

      const restored = sessionsService.restoreSessionById('sess-life-1');
      assert.equal(restored.isArchived, false);
      assert.equal(sessionsService.listArchivedSessions().some((s) => s.sessionId === 'sess-life-1'), false);

      const deleted = await sessionsService.deleteOrArchiveSessionById('sess-life-1', {
        force: true,
        deletedFromDisk: true,
      });
      assert.equal(deleted.action, 'deleted');
      assert.equal(deleted.deletedFromDisk, true);
      assert.equal(sessionsDb.getSessionById('sess-life-1'), null);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
