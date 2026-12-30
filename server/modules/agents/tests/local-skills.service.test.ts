import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';

import Database from 'better-sqlite3';

import { createAgentsService } from '@/modules/agents/agents.service.js';
import { syncAgentLocalSkills } from '@/modules/agents/services/local-skills.service.js';
import {
  APP_CONFIG_TABLE_SCHEMA_SQL, createWorkbenchAgentsRepository, createWorkbenchTasksRepository,
  SYNC_V3_TABLES_SCHEMA_SQL, WORKBENCH_AGENTS_TABLES_SCHEMA_SQL, WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
} from '@/modules/database/index.js';

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-skills-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

it('installs approved bytes only in the provider-specific employee directory for all six engines', (t) => {
  const root = fixture(t);
  for (const [id, folder] of Object.entries({
    claude: '.claude', gemini: '.gemini', codex: '.agents', agy: '.agents', opencode: '.agents', pi: '.agents',
  })) {
    const workspaceDir = path.join(root, 'agents', id);
    fs.mkdirSync(workspaceDir, { recursive: true });
    syncAgentLocalSkills(root, { id, workspaceDir }, id);
    assert.deepEqual(fs.readdirSync(workspaceDir), [folder]);
    const skills = path.join(workspaceDir, folder, 'skills');
    assert.deepEqual(fs.readdirSync(skills).sort(), ['friday-cli', 'friday-dev', 'friday-pm', 'friday-qa']);
    for (const [name, hash] of Object.entries({
      pm: '0e24f794cd0a7821cb31fd521cc5fcae747e2bb184e05c6d23484b95f39eae83',
      dev: 'ecf79f7dcd47b7e4a736d65d2f99aa53ff74c462e85c2e1ddd0992120cdea5fd',
      qa: 'a7a3b84ac70dbe8c905ee54adf46cf898ee2a70049a70820826760d7971e884c',
    })) {
      const bytes = fs.readFileSync(path.join(skills, 'friday-' + name, 'SKILL.md'));
      assert.equal(createHash('sha256').update(bytes).digest('hex'), hash);
    }
    const cliSkill = fs.readFileSync(path.join(skills, 'friday-cli', 'SKILL.md'), 'utf8');
    assert.ok(cliSkill.includes('name: friday-cli'));
    assert.ok(cliSkill.includes('friday chat send'));
    assert.ok(cliSkill.includes('--stdin'));
    assert.ok(cliSkill.includes('--content-file'));
    assert.ok(cliSkill.includes('--description-stdin'));
    assert.ok(cliSkill.includes('friday task'));
    assert.ok(cliSkill.includes('friday agent'));
  }
});

it('rejects aliases, links at every level, hard links and non-employee paths', { skip: process.platform === 'win32' }, (t) => {
  const outside = fixture(t);
  const protectedFile = path.join(outside, 'SKILL.md');
  fs.writeFileSync(protectedFile, 'unchanged');
  for (const part of ['agents', 'alice', '.agents', 'skills', 'friday-pm', 'SKILL.md', 'hard']) {
    const root = fixture(t);
    const workspaceDir = path.join(root, 'agents', 'alice');
    const parts = ['agents', 'alice', '.agents', 'skills', 'friday-pm', 'SKILL.md'];
    const dest = path.join(root, ...parts.slice(0, parts.indexOf(part === 'hard' ? 'SKILL.md' : part) + 1));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (part === 'hard') fs.linkSync(protectedFile, dest);
    else fs.symlinkSync(part === 'SKILL.md' ? protectedFile : outside, dest);
    syncAgentLocalSkills(root, { id: 'alice', workspaceDir }, 'codex');
    assert.equal(fs.readFileSync(protectedFile, 'utf8'), 'unchanged');
    assert.deepEqual(fs.readdirSync(outside), ['SKILL.md']);
    assert.equal(part === 'hard' ? fs.statSync(dest).nlink === 2 : fs.lstatSync(dest).isSymbolicLink(), true);
  }
  const root = fixture(t);
  for (const id of ['alice', '', '../alice']) syncAgentLocalSkills(root, { id, workspaceDir: outside }, 'codex');
  assert.deepEqual(fs.readdirSync(outside), ['SKILL.md']);
});

it('creates, switches and upgrades in the personal workspace, preserving custom files and unchanged mtimes', async (t) => {
  const root = fixture(t);
  const db = new Database(':memory:');
  t.after(() => db.close());
  for (const sql of [APP_CONFIG_TABLE_SCHEMA_SQL, WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
    WORKBENCH_AGENTS_TABLES_SCHEMA_SQL, SYNC_V3_TABLES_SCHEMA_SQL]) db.exec(sql);
  const agentsRepository = createWorkbenchAgentsRepository(() => db);
  const service = createAgentsService({
    workbenchRoot: root, nodeId: 'node-self', agentsRepository, tasksRepository: createWorkbenchTasksRepository(() => db),
    broadcast: () => {}, listAllPtySnapshots: () => [], isProviderInstalled: () => true,
    ensureClaudeProjectTrusted: () => true, switchFlushDelayMs: 0,
    stopManagedPtysForAgent: async () => ({ stoppedCount: 0, ptyKeys: [] }),
  });
  const launchCwd = fixture(t);
  const id = 'alice';
  await service.createAgent({ id, name: 'Alice', provider: 'codex', skipSessionBootstrap: true });
  const dir = path.join(root, 'agents', id);
  const file = (engine: string) => path.join(dir, engine, 'skills/friday-dev/SKILL.md');
  const original = fs.readFileSync(file('.agents'), 'utf8');
  const memory = path.join(dir, 'memory.md');
  fs.writeFileSync(memory, 'custom');
  await service.switchAgentProvider(id, { targetProvider: 'gemini' });
  const current = file('.gemini');
  assert.equal(fs.readFileSync(current, 'utf8'), original);
  fs.writeFileSync(current, 'old');
  const custom = path.join(dir, '.gemini/skills/my-skill');
  fs.writeFileSync(custom, 'mine');
  await service.ensureStartupCoordinator();
  assert.equal(fs.readFileSync(current, 'utf8'), original);
  fs.utimesSync(current, 100, 100);
  await service.ensureStartupCoordinator();
  assert.equal(fs.statSync(current).mtimeMs, 100000);
  assert.equal(fs.readFileSync(custom, 'utf8'), 'mine');
  assert.equal(fs.readFileSync(memory, 'utf8'), 'custom');
  assert.equal(fs.existsSync(path.join(launchCwd, '.agents')), false);
  assert.equal(fs.existsSync(path.join(launchCwd, '.gemini')), false);
});
