import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';

import { createAgentsService } from '@/modules/agents/agents.service.js';
import {
  closeConnection, getConnection, getDefaultLocalPeerId, initializeDatabase,
  sessionsDb, workbenchAgentsDb as agents,
} from '@/modules/database/index.js';
import { resolvePiSessionFilePath } from '@/modules/providers/index.js';
import { resolveClaudeProjectDirs, type DispatchManagedPtyInput } from '@/modules/websocket/index.js';

function write(file: string, ...lines: object[]) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
}

async function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cwd-中文 project-'));
  const before = { ...process.env };
  closeConnection();
  Object.assign(process.env, {
    DATABASE_PATH: path.join(root, 'app.db'), ANTIGRAVITY_CLI_DIR: root, CODEX_HOME: root,
    PI_CODING_AGENT_DIR: path.join(root, 'pi'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
  });
  t.after(() => {
    closeConnection();
    for (const key of ['DATABASE_PATH', 'ANTIGRAVITY_CLI_DIR', 'CODEX_HOME', 'PI_CODING_AGENT_DIR', 'CLAUDE_CONFIG_DIR']) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  await initializeDatabase();
  const db = getConnection();
  const nodeId = getDefaultLocalPeerId();
  const old = path.join(root, 'tasks', '_friday');
  const calls: DispatchManagedPtyInput[] = [];
  const service = createAgentsService({
    nodeId, workbenchRoot: root, listAllPtySnapshots: () => [], broadcast: () => {},
    ensureClaudeProjectTrusted: () => true, isProviderInstalled: () => true, switchFlushDelayMs: 0,
    stopManagedPtysForAgent: async () => ({ stoppedCount: 0, ptyKeys: [] }),
    stopManagedPtyForSession: async () => false, collectSessionTokens: async () => 0,
    dispatchPty: input => {
      calls.push(input);
      return { status: 'created', sessionId: input.sessionId ?? null, provider: input.provider, cwd: input.cwd, ptyKey: 'test' };
    },
  });
  function seed(id: string, provider: string, sessionId: string | null, moved = true) {
    const workspaceDir = path.join(root, 'agents', id);
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, 'memory.md'), 'keep\r\n');
    agents.createAgent({ id, name: id, nodeId, workspaceDir, provider, sessionId, isCoordinator: id === 'boss' });
    if (moved) db.prepare('UPDATE workbench_agents SET launch_cwd=? WHERE id=?').run(old, id);
    return workspaceDir;
  }
  function agy(id: string) {
    const file = path.join(root, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
    write(file, { type: 'USER_INPUT', conversationId: id, content: '话题-' + id });
    return file;
  }
  return { root, old, nodeId, db, service, calls, seed, agy };
}

it('repairs index-only drift, protects active and archived rows against rescans, resumes any AGY ID after restart', async t => {
  const { root, old, nodeId, db, service, calls, seed, agy } = await fixture(t);
  const codexId = 'c0c00000-0000-4000-8000-000000000002';
  const codexFile = path.join(root, 'sessions', 'rollout-' + codexId + '.jsonl');
  write(codexFile, { type: 'session_meta', payload: { id: codexId, cwd: old } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'middle-only' }] } });
  sessionsDb.createSession(codexId, 'codex', old, 'custom', undefined, undefined, codexFile);
  db.prepare('UPDATE sessions SET session_id=? WHERE session_id=?').run('app-id', codexId);
  sessionsDb.createSession('boss-session', 'agy', old);
  sessionsDb.createSession('ordinary', 'agy', old);
  agy('boss-session');
  const boss = seed('boss', 'agy', 'boss-session', false);
  const personal = seed('alice', 'codex', codexId);
  const ids = ['first', 'second', 'third'];
  for (const id of ids) {
    const file = agy(id);
    agents.insertAgentSessionHistory({ agentId: 'alice', nodeId, provider: 'agy', sessionId: id,
      switchReason: 'engine_switch', transcriptPath: file });
    db.prepare(`INSERT INTO sessions(session_id,provider_session_id,provider,project_path) VALUES(?,?,'agy',?)`).run(id, id, old);
  }
  agents.createAgent({ id: 'foreign', nodeId: 'remote', name: 'remote', workspaceDir: '/elsewhere', provider: 'agy', sessionId: 'first' });
  assert.deepEqual((await service.ensureStartupCoordinator()).migratedAgentIds.sort(), ['alice', 'boss']);
  assert.equal(agents.getAgent('foreign')?.workspaceDir, '/elsewhere');
  assert.equal(agents.getAgent('alice')?.launchCwd, personal);
  assert.equal(agents.getAgent('alice')?.sessionId, codexId);
  closeConnection();
  await initializeDatabase();
  for (const id of ['boss-session', ...ids]) {
    sessionsDb.createSession(id, 'agy', old);
    assert.equal(sessionsDb.getSessionById(id)?.project_path, id === 'boss-session' ? boss : personal);
    assert.ok(sessionsDb.getSessionById(id)?.jsonl_path?.includes('transcript.jsonl'));
  }
  assert.equal(sessionsDb.createSession(codexId, 'codex', old, 'scan', undefined, undefined, codexFile), 'app-id');
  assert.equal(sessionsDb.getSessionById('app-id')?.project_path, personal);
  assert.equal(sessionsDb.getSessionById('app-id')?.custom_name, 'custom');
  assert.equal(sessionsDb.getSessionById('ordinary')?.project_path, old);
  assert.deepEqual((await service.ensureStartupCoordinator()).migratedAgentIds, []);
  const { history } = await service.listAgentSessionHistory('alice', { provider: 'agy' });
  assert.deepEqual(history.map(row => row.sessionId).sort(), ids);
  const selected = history.find(row => row.sessionId === 'first')!;
  await service.switchAgentProvider('alice', { targetProvider: 'agy', wakeForHandoff: true, resumeHistoryId: selected.id });
  assert.equal(calls[0].cwd, personal);
  assert.equal(calls[0].requireResume, true);
  assert.equal(calls[0].sessionId, 'first');
  assert.match(calls[0].prompt, /middle-only/);
  await service.resetAgentSession('alice');
  assert.deepEqual((await service.listAgentSessionHistory('alice', { provider: 'agy' })).history, []);
  await service.switchAgentProvider('alice', { targetProvider: 'codex', wakeForHandoff: true });
  assert.equal(calls[1].cwd, personal);
  calls[1].onSessionBound?.(codexId);
  assert.equal(agents.getAgent('alice')?.sessionId, null);
  calls[1].onSessionBound?.('new-session');
  assert.equal(agents.getAgent('alice')?.sessionId, 'new-session');
  assert.equal(fs.readFileSync(path.join(personal, 'memory.md'), 'utf8'), 'keep\r\n');
});

it('moves only owned Claude/Pi files, preserves pending original, rejects a different target and retries atomically', async t => {
  const { old, nodeId, service, seed, db } = await fixture(t);
  const personal = seed('boss', 'claude', 'native');
  const from = path.join(resolveClaudeProjectDirs(old)[0], 'native.jsonl');
  const to = path.join(resolveClaudeProjectDirs(personal)[0], 'native.jsonl');
  const pi = resolvePiSessionFilePath('pi-one', old);
  const piTarget = resolvePiSessionFilePath('pi-one', personal);
  write(from, { type: 'user', sessionId: 'native', message: { role: 'user', content: 'old' } });
  write(path.join(path.dirname(from), 'unrelated.jsonl'), { type: 'user', message: { role: 'user', content: 'unrelated' } });
  write(pi, { type: 'session', id: 'pi-one', cwd: old },
    { type: 'message', message: { role: 'user', content: 'pi-history' } });
  agents.insertAgentSessionHistory({ agentId: 'boss', nodeId, provider: 'pi', sessionId: 'pi-one',
    switchReason: 'engine_switch', transcriptPath: pi });
  agents.setPendingHandoff('boss', pi, 0);
  db.prepare('INSERT INTO projects(project_id,project_path) VALUES(?,?)').run('old', old);
  db.prepare(`INSERT INTO sessions(session_id,provider_session_id,provider,project_path,jsonl_path)
    VALUES('native','native','claude',?,?)`).run(old, from);
  write(to, { type: 'user', sessionId: 'native', message: { role: 'user', content: 'different' } });
  await assert.rejects(service.ensureStartupCoordinator(), /未覆盖/);
  assert.equal(agents.getAgent('boss')?.launchCwd, old);
  assert.equal(sessionsDb.getSessionById('native')?.project_path, old);
  assert.match(fs.readFileSync(to, 'utf8'), /different/);
  fs.renameSync(to, to + '.saved');
  await service.ensureStartupCoordinator();
  assert.deepEqual(fs.readFileSync(to), fs.readFileSync(from));
  assert.equal(fs.existsSync(path.join(path.dirname(to), 'unrelated.jsonl')), false);
  assert.deepEqual(fs.readFileSync(piTarget), fs.readFileSync(pi));
  assert.equal(agents.getHandoffSource('boss', piTarget)?.transcriptPath, piTarget);
  sessionsDb.createSession('native', 'claude', old, 'stale', undefined, undefined, from);
  assert.equal(sessionsDb.getSessionById('native')?.jsonl_path, to);
  assert.deepEqual((await service.ensureStartupCoordinator()).migratedAgentIds, []);
  assert.equal((await service.listAgentSessionHistory('boss', { provider: 'pi' })).history[0]?.preview, 'pi-history');
});

it('aborts on missing or mismatched native source and conflicting local owners, without changing the old binding', async t => {
  const { service, seed, old, nodeId, agy } = await fixture(t);
  seed('boss', 'agy', 'same');
  await assert.rejects(service.ensureStartupCoordinator(), /找不到/);
  write(agy('same'), { type: 'USER_INPUT', conversationId: 'other', content: 'bad' });
  await assert.rejects(service.ensureStartupCoordinator(), /标识不匹配/);
  agy('same');
  seed('other', 'codex', null);
  agents.insertAgentSessionHistory({ agentId: 'other', nodeId, provider: 'agy', sessionId: 'same',
    switchReason: 'engine_switch', transcriptPath: agy('same') });
  await assert.rejects(service.ensureStartupCoordinator(), /归属冲突/);
  assert.equal(agents.getAgent('boss')?.launchCwd, old);
});

it('pins the personal Claude copy even when an unindexed legacy bucket is scanned first', async t => {
  const { service, seed, old } = await fixture(t);
  const personal = seed('boss', 'claude', 'owned');
  const from = path.join(resolveClaudeProjectDirs(old)[0], 'owned.jsonl');
  const to = path.join(resolveClaudeProjectDirs(personal)[0], 'owned.jsonl');
  write(from, { type: 'user', sessionId: 'owned', message: { role: 'user', content: 'old' } });
  await service.ensureStartupCoordinator();
  sessionsDb.createSession('owned', 'claude', old, 'stale', undefined, undefined, from);
  assert.equal(sessionsDb.getSessionById('owned')?.jsonl_path, to);
  assert.equal(sessionsDb.getSessionById('owned')?.project_path, personal);
  assert.deepEqual((await service.ensureStartupCoordinator()).migratedAgentIds, []);
});

it('rolls back all employees on a late SQL error and retries without losing the native IDs', async t => {
  const { db, service, seed, old, agy } = await fixture(t);
  const boss = seed('boss', 'agy', 'first');
  const other = seed('other', 'agy', 'second');
  agy('first');
  agy('second');
  db.exec(`CREATE TRIGGER reject_second BEFORE UPDATE OF launch_cwd ON workbench_agents
    WHEN EXISTS(SELECT 1 FROM workbench_agents WHERE launch_cwd = workspace_dir AND id IN ('other','boss'))
    BEGIN SELECT RAISE(ABORT, 'deliberate failure'); END`);
  await assert.rejects(service.ensureStartupCoordinator(), /deliberate failure/);
  for (const id of ['boss', 'other']) assert.equal(agents.getAgent(id)?.launchCwd, old);
  db.exec('DROP TRIGGER reject_second');
  await service.ensureStartupCoordinator();
  assert.equal(agents.getAgent('boss')?.launchCwd, boss);
  assert.equal(agents.getAgent('other')?.launchCwd, other);
  assert.equal(agents.getAgent('other')?.sessionId, 'second');
});
