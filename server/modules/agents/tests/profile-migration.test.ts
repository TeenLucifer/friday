import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';

import Database from 'better-sqlite3';

import { createAgentsService } from '@/modules/agents/agents.service.js';
import { syncWorkspaceRulesFile } from '@/modules/agents/services/rules-sync.service.js';
import {
  APP_CONFIG_TABLE_SCHEMA_SQL, createWorkbenchAgentsRepository, createWorkbenchTasksRepository,
  SYNC_V3_TABLES_SCHEMA_SQL, WORKBENCH_AGENTS_TABLES_SCHEMA_SQL, WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
} from '@/modules/database/index.js';

it('cleans only generated metadata and shipped paragraphs, preserving custom text, mirrors and personal memory on restart', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-profile-'));
  const db = new Database(':memory:');
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const sql of [APP_CONFIG_TABLE_SCHEMA_SQL, WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
    WORKBENCH_AGENTS_TABLES_SCHEMA_SQL, SYNC_V3_TABLES_SCHEMA_SQL]) db.exec(sql);
  const agentsRepository = createWorkbenchAgentsRepository(() => db);
  const service = createAgentsService({
    workbenchRoot: root, nodeId: 'self', agentsRepository, tasksRepository: createWorkbenchTasksRepository(() => db),
    broadcast: () => {}, listAllPtySnapshots: () => [], isProviderInstalled: () => true,
  });
  const old = '负责前端、后端、桌面端、数据库与工程基建的端到端设计与实现；遵循模块边界，保证接口兼容与数据一致性，交付前自测类型检查、Lint 与自动化单测。';
  for (const id of ['stock', 'edited', 'manual']) {
    const workspaceDir = path.join(root, 'agents', id);
    fs.mkdirSync(workspaceDir, { recursive: true });
    agentsRepository.createAgent({ id, nodeId: 'self', name: id, workspaceDir, provider: 'gemini',
      sessionId: id, avatarPokemonId: id === 'stock' ? 7 : null });
    const lines = ['# Agent 档案：' + id, '', '- **人员 ID**：`' + id + '`', '- **职能分类**：`工程全栈`',
      '- **个人工作空间**：' + workspaceDir, '', '## 通用协作规范', '## 职责定位', '全局自定义  ', '',
      '## 职能定位与交付规范（工程全栈）', '', id === 'stock' ? old : '手写要求  ', '', '## 补充说明', '备注', ''];
    fs.writeFileSync(path.join(workspaceDir, 'AGENTS.md'), id === 'manual' ? '# 手写\n- **职能分类**：`不可动`' : lines.join('\r\n'));
    fs.writeFileSync(path.join(workspaceDir, 'memory.md'), '不改\r\n');
    await syncWorkspaceRulesFile(workspaceDir, 'gemini');
  }
  await service.ensureStartupCoordinator();
  for (const id of ['stock', 'edited', 'manual']) {
    const dir = path.join(root, 'agents', id);
    const profile = path.join(dir, 'AGENTS.md');
    const body = fs.readFileSync(profile, 'utf8');
    if (id === 'manual') assert.equal(body, '# 手写\n- **职能分类**：`不可动`');
    else {
      assert.doesNotMatch(body, /职能|工程全栈|接口兼容/);
      assert.ok(body.includes('## 职责定位\r\n全局自定义  \r\n'));
      assert.ok(body.endsWith('## 补充说明\r\n备注\r\n'));
      assert.ok(body.includes(id === 'stock' ? 'friday:pokemon-persona:start' : '手写要求  \r\n'));
      assert.doesNotMatch(fs.readFileSync(path.join(dir, 'GEMINI.md'), 'utf8'), /职能|工程全栈/);
    }
    fs.utimesSync(profile, 100, 100);
    await service.ensureStartupCoordinator();
    assert.equal(fs.statSync(profile).mtimeMs, 100000);
    assert.equal(fs.readFileSync(path.join(dir, 'memory.md'), 'utf8'), '不改\r\n');
    assert.equal(agentsRepository.getAgent(id)?.sessionId, id);
  }
});
