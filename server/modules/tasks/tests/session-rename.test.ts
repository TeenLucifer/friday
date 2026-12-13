import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import Database from 'better-sqlite3';
import express from 'express';

import {
  createWorkbenchAgentsRepository,
  createWorkbenchTasksRepository,
  WORKBENCH_AGENTS_TABLES_SCHEMA_SQL,
} from '@/modules/database/index.js';
import {
  escapePbtxtString,
  syncNativeSessionTitle,
  updatePbtxtTitle,
} from '@/modules/tasks/native-session-title.service.js';
import { createTasksRouter } from '@/modules/tasks/tasks.routes.js';
import { createTasksService } from '@/modules/tasks/tasks.service.js';

function createTempWorkbench() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-session-rename-test-'));
  fs.mkdirSync(path.join(root, 'tasks'), { recursive: true });
  return root;
}

async function startRouterServer(router: express.Router): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const app = express();
  app.use(express.json());
  app.use('/api/tasks', router);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

test('escapePbtxtString and updatePbtxtTitle preserve other fields, escape special chars, and support clearing', () => {
  assert.equal(escapePbtxtString('a\\b "c"\nd\te'), 'a\\\\b \\"c\\"\\nd\\te');

  const existing = [
    'pinned: true',
    'title:"Old Title"',
    'archived: false',
    'tags: "work"',
    'nested {',
    '  title: "Keep Nested"',
    '}',
  ].join('\n');

  const updated = updatePbtxtTitle(existing, 'New "Title" \\ Line1\nLine2');
  assert.equal(
    updated,
    [
      'pinned: true',
      'title: "New \\"Title\\" \\\\ Line1\\nLine2"',
      'archived: false',
      'tags: "work"',
      'nested {',
      '  title: "Keep Nested"',
      '}',
      '',
    ].join('\n'),
  );

  // Inserting into a file without an existing top-level title keeps existing fields intact.
  const inserted = updatePbtxtTitle('pinned: true\ntags: "alpha"\n', 'Inserted Title');
  assert.equal(inserted, 'title: "Inserted Title"\npinned: true\ntags: "alpha"\n');

  // Clearing removes only the top-level title line and keeps nested title and other fields.
  const cleared = updatePbtxtTitle(updated, null);
  assert.equal(
    cleared,
    [
      'pinned: true',
      'archived: false',
      'tags: "work"',
      'nested {',
      '  title: "Keep Nested"',
      '}',
      '',
    ].join('\n'),
  );
});

test('syncNativeSessionTitle writes AGY pbtxt, Codex session_index.jsonl, and Claude custom-title JSONL safely', async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'native-title-sync-test-'));
  const agyDataDir = path.join(sandbox, 'agy');
  const codexHome = path.join(sandbox, 'codex');
  const claudeProjectsDir = path.join(sandbox, 'claude', 'projects');
  const claudeProjectSubdir = path.join(claudeProjectsDir, '-Users-demo-project');

  fs.mkdirSync(path.join(agyDataDir, 'annotations'), { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(claudeProjectSubdir, { recursive: true });

  try {
    // 1. AGY: update existing pbtxt while preserving fields, then clear title.
    const agyPbtxt = path.join(agyDataDir, 'annotations', 'agy-sess-1.pbtxt');
    fs.writeFileSync(agyPbtxt, 'pinned: true\ntags: "ops"\n', 'utf8');

    const agySet = await syncNativeSessionTitle(
      { provider: 'agy', sessionId: 'agy-sess-1', title: '重构 "任务栏" \\ v2' },
      { agyDataDir },
    );
    assert.deepEqual(agySet, { attempted: true, synced: true, provider: 'agy' });
    assert.equal(
      fs.readFileSync(agyPbtxt, 'utf8'),
      'title: "重构 \\"任务栏\\" \\\\ v2"\npinned: true\ntags: "ops"\n',
    );

    const agyClear = await syncNativeSessionTitle(
      { provider: 'agy', sessionId: 'agy-sess-1', title: '   ' },
      { agyDataDir },
    );
    assert.deepEqual(agyClear, { attempted: true, synced: true, provider: 'agy' });
    assert.equal(fs.readFileSync(agyPbtxt, 'utf8'), 'pinned: true\ntags: "ops"\n');

    // 2. Codex: append to session_index.jsonl even when existing file lacks trailing newline.
    const codexIndex = path.join(codexHome, 'session_index.jsonl');
    fs.writeFileSync(codexIndex, '{"id":"existing","thread_name":"Old","updated_at":"2026-01-01T00:00:00.000Z"}', 'utf8');

    const fixedNow = new Date('2026-12-03T14:50:00.000Z');
    const codexSet = await syncNativeSessionTitle(
      { provider: 'codex', sessionId: 'codex-sess-1', title: '排查终端闪烁' },
      { codexHome, now: () => fixedNow },
    );
    assert.deepEqual(codexSet, { attempted: true, synced: true, provider: 'codex' });
    const codexLines = fs.readFileSync(codexIndex, 'utf8').trim().split('\n');
    assert.equal(codexLines.length, 2);
    assert.deepEqual(JSON.parse(codexLines[1]), {
      id: 'codex-sess-1',
      thread_name: '排查终端闪烁',
      updated_at: '2026-12-03T14:50:00.000Z',
    });

    // Empty title for Codex skips append.
    const codexEmpty = await syncNativeSessionTitle(
      { provider: 'codex', sessionId: 'codex-sess-1', title: '' },
      { codexHome },
    );
    assert.deepEqual(codexEmpty, { attempted: false, synced: false, provider: 'codex' });
    assert.equal(fs.readFileSync(codexIndex, 'utf8').trim().split('\n').length, 2);

    // 3. Claude: locate <sessionId>.jsonl in project subdir and append custom-title without trailing newline issues.
    const claudeJsonl = path.join(claudeProjectSubdir, 'claude-sess-1.jsonl');
    fs.writeFileSync(claudeJsonl, '{"type":"user","message":"hello"}', 'utf8');

    const claudeSet = await syncNativeSessionTitle(
      { provider: 'claude', sessionId: 'claude-sess-1', title: '架构评审纪要' },
      { claudeProjectsDir },
    );
    assert.deepEqual(claudeSet, { attempted: true, synced: true, provider: 'claude' });
    const claudeLines = fs.readFileSync(claudeJsonl, 'utf8').trim().split('\n');
    assert.equal(claudeLines.length, 2);
    assert.deepEqual(JSON.parse(claudeLines[1]), {
      type: 'custom-title',
      customTitle: '架构评审纪要',
      sessionId: 'claude-sess-1',
    });

    // Empty title for Claude skips append.
    const claudeEmpty = await syncNativeSessionTitle(
      { provider: 'claude', sessionId: 'claude-sess-1', title: '   ' },
      { claudeProjectsDir },
    );
    assert.deepEqual(claudeEmpty, { attempted: false, synced: false, provider: 'claude' });
    assert.equal(fs.readFileSync(claudeJsonl, 'utf8').trim().split('\n').length, 2);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('syncNativeSessionTitle degrades gracefully when underlying directories or session files are missing', async () => {
  const missingRoot = path.join(os.tmpdir(), `nonexistent-native-sync-${Date.now()}`);
  const warnings: string[] = [];
  const logger = { warn: (...args: unknown[]) => warnings.push(args.join(' ')) };

  const agyMissing = await syncNativeSessionTitle(
    { provider: 'agy', sessionId: 'agy-1', title: 'Title' },
    { agyDataDir: path.join(missingRoot, 'agy'), logger },
  );
  assert.equal(agyMissing.attempted, true);
  assert.equal(agyMissing.synced, false);
  assert.equal(agyMissing.provider, 'agy');
  assert.ok(agyMissing.error);

  const codexMissing = await syncNativeSessionTitle(
    { provider: 'codex', sessionId: 'codex-1', title: 'Title' },
    { codexHome: path.join(missingRoot, 'codex'), logger },
  );
  assert.equal(codexMissing.attempted, true);
  assert.equal(codexMissing.synced, false);
  assert.equal(codexMissing.provider, 'codex');
  assert.ok(codexMissing.error);

  const claudeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-empty-projects-'));
  try {
    const claudeMissingFile = await syncNativeSessionTitle(
      { provider: 'claude', sessionId: 'missing-session', title: 'Title' },
      { claudeProjectsDir: claudeDir, logger },
    );
    assert.equal(claudeMissingFile.attempted, true);
    assert.equal(claudeMissingFile.synced, false);
    assert.equal(claudeMissingFile.provider, 'claude');
    assert.ok(claudeMissingFile.error?.includes('missing-session.jsonl'));
  } finally {
    fs.rmSync(claudeDir, { recursive: true, force: true });
  }
});

test('tasks service and PATCH /api/tasks/:taskId/sessions/:sessionId resolve agents SSOT, sync native CLI titles, retire POST/DELETE sessions routes, and validate errors', async () => {
  const root = createTempWorkbench();
  const agyDataDir = path.join(root, '.agy-test');
  fs.mkdirSync(path.join(agyDataDir, 'annotations'), { recursive: true });

  const db = new Database(':memory:');
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE workbench_tasks (
      node_id TEXT NOT NULL DEFAULT 'local', id TEXT NOT NULL, title TEXT NOT NULL, parent_id TEXT,
      status TEXT NOT NULL DEFAULT 'in_progress', priority TEXT NOT NULL DEFAULT 'medium',
      sort_order INTEGER NOT NULL DEFAULT 0, description TEXT NOT NULL DEFAULT '',
      avatar_pokemon_id INTEGER, assignee_agent_id TEXT, task_dir TEXT NOT NULL DEFAULT '',
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (node_id, id)
    );
    CREATE TABLE workbench_task_repos (node_id TEXT NOT NULL DEFAULT 'local', task_id TEXT NOT NULL, repo_name TEXT NOT NULL, PRIMARY KEY (node_id, task_id, repo_name));
    CREATE TABLE workbench_task_checklist (id INTEGER PRIMARY KEY AUTOINCREMENT, node_id TEXT NOT NULL DEFAULT 'local', task_id TEXT NOT NULL, text TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, sort_order INTEGER NOT NULL DEFAULT 0, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE workbench_task_artifacts (id INTEGER PRIMARY KEY AUTOINCREMENT, node_id TEXT NOT NULL DEFAULT 'local', task_id TEXT NOT NULL, path TEXT NOT NULL, label TEXT NOT NULL DEFAULT '', created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP);
    ${WORKBENCH_AGENTS_TABLES_SCHEMA_SQL}
  `);
  const repository = createWorkbenchTasksRepository(() => db);
  const agentsRepository = createWorkbenchAgentsRepository(() => db);

  const service = createTasksService({
    workbenchRoot: root,
    repository,
    agentsRepository,
    broadcast: () => undefined,
    ensureWorkbenchProject: () => 'proj-wb',
    resolveRepoProjectId: () => null,
    nativeTitleSyncOptions: {
      agyDataDir,
      codexHome: path.join(root, '.missing-codex'),
      claudeProjectsDir: path.join(root, '.missing-claude'),
    },
  });
  const server = await startRouterServer(createTasksRouter(service));

  try {
    agentsRepository.createAgent({
      id: 'agy-rename-agent',
      name: 'AGY 员工',
      isCoordinator: false,
      provider: 'agy',
      sessionId: 'shared-id',
      workspaceDir: path.join(root, 'agents', 'agy-rename-agent'),
      launchCwd: path.join(root, 'agents', 'agy-rename-agent'),
    });
    agentsRepository.createAgent({
      id: 'codex-rename-agent',
      name: 'Codex 员工',
      isCoordinator: false,
      provider: 'codex',
      sessionId: 'shared-id',
      workspaceDir: path.join(root, 'agents', 'codex-rename-agent'),
      launchCwd: path.join(root, 'agents', 'codex-rename-agent'),
    });

    await service.createTask({
      id: 'rename-demo',
      title: '改名测试任务',
    });

    // 0. Retired legacy routes POST/DELETE /:taskId/sessions return 404.
    const postLegacyRes = await fetch(`${server.baseUrl}/api/tasks/rename-demo/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'agy', id: 'shared-id', label: 'old' }),
    });
    assert.equal(postLegacyRes.status, 404);
    const deleteLegacyRes = await fetch(`${server.baseUrl}/api/tasks/rename-demo/sessions/shared-id?provider=agy`, {
      method: 'DELETE',
    });
    assert.equal(deleteLegacyRes.status, 404);

    // 1. Rename AGY session by exact provider match -> syncs pbtxt without touching workbench_task_sessions.
    const renameAgyRes = await fetch(`${server.baseUrl}/api/tasks/rename-demo/sessions/shared-id`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: '  AGY 新标题  ', provider: 'agy' }),
    });
    assert.equal(renameAgyRes.status, 200);
    const renameAgyJson = await renameAgyRes.json() as {
      task: { id: string; sessions: unknown[] };
      nativeSync: { attempted: boolean; synced: boolean; provider: string };
    };
    assert.equal(renameAgyJson.task.id, 'rename-demo');
    assert.deepEqual(renameAgyJson.task.sessions, []);
    assert.deepEqual(renameAgyJson.nativeSync, { attempted: true, synced: true, provider: 'agy' });
    assert.equal(
      fs.readFileSync(path.join(agyDataDir, 'annotations', 'shared-id.pbtxt'), 'utf8'),
      'title: "AGY 新标题"\n',
    );

    // 2. Rename Codex session when ~/.codex is missing -> still returns 200 with nativeSync.synced=false.
    const renameCodexRes = await fetch(`${server.baseUrl}/api/tasks/rename-demo/sessions/shared-id`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Codex 新标题', provider: 'codex' }),
    });
    assert.equal(renameCodexRes.status, 200);
    const renameCodexJson = await renameCodexRes.json() as {
      task: { id: string };
      nativeSync: { attempted: boolean; synced: boolean; provider: string; error?: string };
    };
    assert.equal(renameCodexJson.task.id, 'rename-demo');
    assert.equal(renameCodexJson.nativeSync.attempted, true);
    assert.equal(renameCodexJson.nativeSync.synced, false);
    assert.equal(renameCodexJson.nativeSync.provider, 'codex');
    assert.ok(renameCodexJson.nativeSync.error);

    // 3. Clear AGY session label -> removes title line from pbtxt.
    const clearAgyRes = await fetch(`${server.baseUrl}/api/tasks/rename-demo/sessions/shared-id`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: '   ', provider: 'agy' }),
    });
    assert.equal(clearAgyRes.status, 200);
    const clearAgyJson = await clearAgyRes.json() as {
      nativeSync: { attempted: boolean; synced: boolean; provider: string };
    };
    assert.equal(clearAgyJson.nativeSync.synced, true);
    assert.equal(fs.readFileSync(path.join(agyDataDir, 'annotations', 'shared-id.pbtxt'), 'utf8'), '');

    // 4. Route validation checks (400 / 404).
    const badLabelRes = await fetch(`${server.baseUrl}/api/tasks/rename-demo/sessions/shared-id`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 123 }),
    });
    assert.equal(badLabelRes.status, 400);

    const badProviderRes = await fetch(`${server.baseUrl}/api/tasks/rename-demo/sessions/shared-id`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'ok', provider: 'unknown-provider' }),
    });
    assert.equal(badProviderRes.status, 400);

    const missingSessionRes = await fetch(`${server.baseUrl}/api/tasks/rename-demo/sessions/does-not-exist`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'ok' }),
    });
    assert.equal(missingSessionRes.status, 404);

    const missingTaskRes = await fetch(`${server.baseUrl}/api/tasks/no-such-task/sessions/shared-id`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'ok' }),
    });
    assert.equal(missingTaskRes.status, 404);
  } finally {
    await server.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
