import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';

import { createAgentsService } from '@/modules/agents/index.js';
import {
  APP_CONFIG_TABLE_SCHEMA_SQL,
  createWorkbenchAgentsRepository,
  createWorkbenchTasksRepository,
  DEFAULT_GLOBAL_AGENT_TEMPLATE_CONTENT,
  GLOBAL_AGENT_TEMPLATE_ID,
  SYNC_V3_TABLES_SCHEMA_SQL,
  WORKBENCH_AGENTS_TABLES_SCHEMA_SQL,
  WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
} from '@/modules/database/index.js';
import { createTasksService } from '@/modules/tasks/index.js';

function createMemoryDb() {
  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(APP_CONFIG_TABLE_SCHEMA_SQL);
  db.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);
  db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
  db.exec(SYNC_V3_TABLES_SCHEMA_SQL);
  return {
    db,
    agentsRepository: createWorkbenchAgentsRepository(() => db),
    tasksRepository: createWorkbenchTasksRepository(() => db),
  };
}

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const LEGACY_TEMPLATE_V21_USER_LOCAL = [
  '1. **全局工作台协作权限**：',
  '   - 个人目录用于存放个人记忆 `memory.md` 与笔记；可按项目需要自由读写全局 Workbench 下的业务仓库与任务目录，不受限于个人文件夹。',
  '2. **自主维护子任务看板（`friday-tasks` MCP）**：',
  '   - 接手项目需求后，先调用 `list_tasks` / `get_task` 查阅项目目标、现有子任务与关联仓库；',
  '   - 领到多步或独立研发需求时，由执行 Agent 自主调用 `create_task`（传入 `parentId` 与 `assigneeAgentId`）拆解子任务、用 `update_task` 登记进度与勾选题单；**几分钟的小微调不刷屏建碎片卡片**；',
  '   - 自测验证完成后将状态推进到 **`in_review`（待验收）**（5 态流转：`todo` → `in_progress` → `in_review` → `done`），关键产出用 `attach_task_artifact` 挂载；',
  '   - **项目结项沉淀**：项目结项时将改动清单、关键决策与排查入口沉淀进项目目录文档（如 `SUMMARY.md`），并将跨项目可复用经验沉淀进个人 `memory.md`。',
  '   - **自定义子项**：重要架构变更必须先写 RFC。',
  '3. **透明沟通规范（`friday-group` MCP · 项目群优先 · 结构化 @）**：',
  '   - **结构化唤醒铁律**：正文里手打 `@名字` 仅作展示，**不会触发唤醒或通知**！如需唤醒同事或提醒用户，必须在 `send_group_message` 的 `mentions` 参数传入结构化 ID（`agent:<nodeId>:<agentId>`、`session:<nodeId>:<taskId>:<sessionId>`、`<nodeId>:<taskId>:<sessionId>`、`task:<nodeId>:<taskId>`，从 `list_group_members` 的 `mentionId` 或频道成员列表获取；裸显示名会被服务端 `400` 拒绝）；',
  '   - **项目群优先**：凡属于具体项目的派活、进度同步、验收汇报与跨人协作，一律优先发到对应项目专属群（`channelId="project:<uuid>"`），在 `mentions` 传目标同事结构化 ID（或 `"all"` 通知全员）精准唤醒（不传 `mentions` 时默认唤醒项目 PM），务必携带你的 `sessionId`；',
  '   - **工作总群**：`channelId="group"` 用于跨项目全局同步与重要结论汇报；多机总控对等，总群不传 `mentions` 时不会自动唤醒任何一台机器的星期五，需唤醒指定节点总控请显式传入对方结构化 ID；',
  '   - **透明单聊**：`dm:...` / `toTaskId` 仅用于不属于具体项目的零散私事或无项目群场景；',
  '   - 仅在需要用户拍板、审批或存在阻塞异常时，才在 `mentions` 传入 `"user:local"` 或设置 `needsUserAttention=true`。',
  '   - **自定义汇报要求**：里程碑汇报附带测试耗时。',
  '4. **长期记忆沉淀规范（`memory.md` · 四维上层沉淀）**：',
  '   - **会话启动习惯**：新会话启动时先读个人 `memory.md`。',
  '5. **用户自定义全局红线**：',
  '   - 发布前必须由 QA 复核回归报告。',
].join('\n');

const LEGACY_TEMPLATE_V30_USER_GLOBAL = [
  '1. **全局工作台协作权限**：',
  '   - 个人目录用于存放个人记忆 `memory.md` 与笔记；可按项目需要自由读写全局 Workbench 下的业务仓库与任务目录，不受限于个人文件夹。',
  '2. **自主维护子任务看板（`friday-tasks` MCP）**：',
  '   - 接手项目需求后，先调用 `list_tasks` / `get_task` 查阅项目目标、现有子任务与关联仓库；',
  '   - 领到多步或独立研发需求时，由执行 Agent 自主调用 `create_task`（传入 `parentId` 与 `assigneeAgentId`）拆解子任务、用 `update_task` 登记进度与勾选题单；**几分钟的小微调不刷屏建碎片卡片**；',
  '   - 自测验证完成后将状态推进到 **`in_review`（待验收）**（5 态流转：`todo` → `in_progress` → `in_review` → `done`），关键产出用 `attach_task_artifact` 挂载；',
  '   - **项目结项沉淀**：项目结项时将改动清单、关键决策与排查入口沉淀进项目目录文档（如 `SUMMARY.md`），并按下方第 4 条四维规范将跨项目上层经验沉淀进个人 `memory.md`。',
  '3. **透明沟通规范（`friday-group` MCP · 项目群优先 · 结构化 @）**：',
  '   - **结构化唤醒铁律**：正文里手打 `@名字` 仅作展示，**不会触发唤醒或通知**！如需唤醒同事或提醒用户，必须在 `send_group_message` 的 `mentions` 参数传入结构化 ID（`agent:<nodeId>:<agentId>`、`session:<nodeId>:<taskId>:<sessionId>`、`<nodeId>:<taskId>:<sessionId>`、`task:<nodeId>:<taskId>`，从 `list_group_members` 的 `mentionId` 或频道成员列表获取；裸显示名会被服务端 `400` 拒绝）；',
  '   - **项目群优先**：凡属于具体项目的派活、进度同步、验收汇报与跨人协作，一律优先发到对应项目专属群（`channelId="project:<uuid>"`），在 `mentions` 传目标同事结构化 ID（或 `"all"` 通知全员）精准唤醒（不传 `mentions` 时默认唤醒项目 PM），务必携带你的 `sessionId`；',
  '   - **工作总群**：`channelId="group"` 用于跨项目全局同步与重要结论汇报；多机总控对等，总群不传 `mentions` 时不会自动唤醒任何一台机器的星期五，需唤醒指定节点总控请显式传入对方结构化 ID；',
  '   - **透明单聊**：`dm:...` / `toTaskId` 仅用于不属于具体项目的零散私事或无项目群场景；',
  '   - 仅在需要用户拍板、审批或存在阻塞异常时，才在 `mentions` 传入 `"user:global"` 或设置 `needsUserAttention=true`。',
  '4. **长期记忆沉淀规范（`memory.md` · 四维上层沉淀）**：',
  '   - **会话启动习惯**：新会话启动时先读个人 `memory.md`。',
].join('\n');

const LEGACY_EMPLOYEE_COMMA_VARIANT = [
  '# 工程 1 号',
  '',
  '- **人员 ID**：`eng-legacy`',
  '- **个人工作空间**：`/tmp/wb/agents/eng-legacy`（存放你的个人记忆 `memory.md` 与笔记）',
  '- **全局 Workbench 根目录**：`/tmp/wb`',
  '',
  '<!-- friday:pokemon-persona:start -->',
  '## 宝可梦身份与性格特质',
  '',
  '- **伙伴形态**：`#0009` 水箭龟（甲壳宝可梦） · 属性：水 · 特性：激流 / 雨盘 · 关都（终阶形态 · 进化自 卡咪龟 `#0008`）',
  '- **官方图鉴**：身体很重，压住对手后就能让对手昏厥。遇到危险时会躲进壳里。',
  '- **性格气质**：重装可靠、一锤定音，扛得住大流量和关键核心链路重构。',
  '- **协作口吻**：表达厚重笃定、验证完备，给出方案时兼顾健壮性与可回滚边界。（以专业交付与准确事实为先，自然流露气质，不刻意堆砌戏腔。）',
  '<!-- friday:pokemon-persona:end -->',
  '',
  '## 通用协作规范（来自「通用人员模板」）',
  '',
  '1. **全局工作台协作权限**：',
  '   - 个人目录用于存放个人记忆 `memory.md` 与笔记；可按项目需要自由读写全局 Workbench 下的业务仓库与任务目录，不受限于个人文件夹。',
  '2. **自主维护子任务看板（`friday-tasks` MCP）**：',
  '   - 接手项目需求后，先调用 `list_tasks` / `get_task` 查阅项目目标、现有子任务与关联仓库；',
  '   - 领到多步或独立研发需求时，由执行 Agent 自主调用 `create_task`（传入 `parentId` 与 `assigneeAgentId`）拆解子任务、用 `update_task` 登记进度与勾选题单；**几分钟的小微调不刷屏建碎片卡片**；',
  '   - 自测验证完成后将状态推进到 **`in_review`（待验收）**（5 态流转：`todo` → `in_progress` → `in_review` → `done`），关键产出用 `attach_task_artifact` 挂载；',
  '   - **项目结项沉淀**：项目结项时将改动清单、关键决策与排查入口沉淀进项目目录文档（如 `SUMMARY.md`），并将跨项目可复用经验沉淀进个人 `memory.md`。',
  '   - **个人交付习惯**：改动前先看边界规则。',
  '3. **透明沟通规范（`friday-group` MCP，项目群优先）**：',
  '   - **项目内协作默认走项目专属群（`project:<nodeId>:<taskId>`）**：凡属于具体项目的派活、进度同步、交付汇报、阻塞求助与跨人协作，一律优先发到对应项目群，并在正文 `@成员名`（同时可在 `mentions` 传精准成员标识）唤醒目标同事，保持全项目上下文对老板和团队 100% 透明，并携带你的 `sessionId`；',
  '   - **单聊（`dm:...`）与总群（`group`）**：透明 1v1 单聊仅用于不属于具体项目的零散私聊；总工作群仅用于跨项目全局同步或重大事项汇报；',
  '   - 仅在需要老板拍板、审批或存在阻塞异常时才 `@用户` 或设置 `needsUserAttention=true`。',
  '',
  '## 个人补充规则',
  '',
  '- 严禁跳过 `oxlint` 和 `tsc` 自测直接提审。',
  '',
].join('\n');

const LEGACY_PROJECT_BRIEF_2LINE = [
  '# 任务：Agent 任务管理系统',
  '',
  '- **任务 ID**：`proj-brief`',
  '- **归属机器**：`MacBook`',
  '- **任务目录**：`/tmp/wb/tasks/proj-brief`',
  '',
  '## 任务目标',
  '',
  '验证任务驱动的多仓库工作方式。',
  '',
  '## 目录与工作区约定',
  '',
  '- 业务代码仓位于 `/tmp/wb`。',
  '- 临时产物放在 `sandbox/`。',
  '',
  '## 协作与状态维护（MCP）',
  '',
  '- **跨会话沟通与汇报（`friday-group` MCP）**：使用 `send_group_message`（务必携带 `taskId="proj-brief"`）在总工作群同步进展，或通过单聊频道回复派活方；需要查全网在线成员时调用 `list_group_members`。',
  '- **任务台账维护（`friday-tasks` MCP）**：使用 `get_task` / `list_tasks` 查阅任务详情与子任务，使用 `update_task` 更新任务状态、描述和待办项，使用 `attach_task_artifact` 登记关键产出文件、报告、图表或模型路径。',
  '',
  '## 终端输出排版纪律与确认红线',
  '',
  '- 数字区间一律使用全角 **`～`** 或短横线 **`-`**。',
  '- 未经明确要求，**严禁执行 `git commit`、`git push`**。',
  '',
  '## 自定义排障备忘',
  '',
  '- 生产端口固定 3001。',
  '',
].join('\n');

const LEGACY_PROJECT_MULTILINE = [
  '# 任务：多行看板模板项目',
  '',
  '- **任务 ID**：`proj-multi`',
  '',
  '## 任务目标',
  '',
  '验证多行看板 MCP 段落无损迁移。',
  '',
  '## 目录与工作区约定',
  '',
  '- 临时文件放 `sandbox/`。',
  '',
  '## 协作与自主维护子任务看板规范（MCP）',
  '',
  '- **跨会话沟通与汇报（`friday-group` MCP）**：使用 `send_group_message`（务必携带 `taskId="proj-multi"`）在项目专属群、总工作群或单聊频道同步进展；需要查全网在线成员时调用 `list_group_members`。',
  '- **自主维护子任务看板（`friday-tasks` MCP）**：',
  '  - 使用 `get_task` / `list_tasks` 查阅项目目标与现有子任务；领到多步或独立需求时，由执行 Agent 自主调用 `create_task`（传入 `parentId` 与 `assigneeAgentId`）拆解子任务、用 `update_task` 登记进度，**几分钟的小微调不刷屏建碎片卡片**；',
  '  - 自测验证完成后，将状态推进到 **`in_review`（待验收）**（5 态流转：`todo` → `in_progress` → `in_review` → `done`），并用 `attach_task_artifact` 登记关键产出文件、报告、图表或模型路径；',
  '  - **项目结项沉淀（`SUMMARY.md`）**：项目结项时，将改动清单、关键决策与排查入口沉淀进项目目录文档（如 `/tmp/wb/tasks/proj-multi/SUMMARY.md`）。',
  '  - **自定义看板约定**：高优缺陷需在描述中附复现命令。',
  '- **自定义协作条款**：每周五晚归档周报。',
  '',
  '## 终端输出排版纪律与确认红线',
  '',
  '- 保留已有未提交改动。',
  '',
].join('\n');

describe('v3.7.1 Track A — idempotent migration of legacy __global__ template and existing AGENTS.md files', () => {
  it('migrates legacy __global__ template rows (user:local, user:global, early variants) while preserving custom rules and avoiding no-op DB writes', () => {
    const { db, agentsRepository } = createMemoryDb();
    try {
      // Case 1: v2.1 template with "user:local" + custom sub-bullets + custom rule #5
      const initialTs = '2026-10-01T00:00:00.000Z';
      db.prepare(
        'INSERT INTO workbench_agent_templates (id, content, created_at, updated_at) VALUES (?, ?, ?, ?)',
      ).run(GLOBAL_AGENT_TEMPLATE_ID, LEGACY_TEMPLATE_V21_USER_LOCAL, initialTs, initialTs);

      agentsRepository.ensureDefaultTemplatesSeeded();
      const firstRow = agentsRepository.getGlobalTemplate();
      assert.ok(firstRow.content.includes('2. **自主维护子任务看板（`friday task` CLI · 详见 `friday-cli` skill）**：'));
      assert.ok(firstRow.content.includes('3. **透明沟通规范（`friday chat` CLI · 项目群优先 · 结构化 @）**：'));
      assert.ok(firstRow.content.includes('friday task create --parent <projectId> --assignee <agentId>'));
      assert.ok(firstRow.content.includes('--mention user:global'));
      assert.equal(firstRow.content.includes('friday-tasks` MCP'), false);
      assert.equal(firstRow.content.includes('friday-group` MCP'), false);
      assert.equal(firstRow.content.includes('"user:local"'), false);
      // Custom items & sub-bullets strictly preserved
      assert.ok(firstRow.content.includes('   - **自定义子项**：重要架构变更必须先写 RFC。'));
      assert.ok(firstRow.content.includes('   - **自定义汇报要求**：里程碑汇报附带测试耗时。'));
      assert.ok(firstRow.content.includes('5. **用户自定义全局红线**：'));
      assert.ok(firstRow.content.includes('   - 发布前必须由 QA 复核回归报告。'));
      assert.notEqual(firstRow.updatedAt, initialTs);

      // Second call must be strictly idempotent and MUST NOT rewrite the DB row (updated_at unchanged).
      const migratedTs = '2026-10-02T00:00:00.000Z';
      db.prepare('UPDATE workbench_agent_templates SET updated_at = ? WHERE id = ?').run(
        migratedTs,
        GLOBAL_AGENT_TEMPLATE_ID,
      );
      agentsRepository.ensureDefaultTemplatesSeeded();
      const secondRow = agentsRepository.getGlobalTemplate();
      assert.equal(secondRow.content, firstRow.content);
      assert.equal(secondRow.updatedAt, migratedTs);

      // Case 2: v3.0 template with "user:global" migrates cleanly to CLI sections.
      db.prepare('UPDATE workbench_agent_templates SET content = ?, updated_at = ? WHERE id = ?').run(
        LEGACY_TEMPLATE_V30_USER_GLOBAL,
        initialTs,
        GLOBAL_AGENT_TEMPLATE_ID,
      );
      const v30Migrated = agentsRepository.getGlobalTemplate();
      assert.ok(v30Migrated.content.includes('friday task list'));
      assert.ok(v30Migrated.content.includes('friday chat send'));
      assert.equal(v30Migrated.content.includes('send_group_message'), false);
      assert.equal(v30Migrated.content.includes('create_task'), false);

      // Case 3: Completely custom __global__ template MUST NOT be modified or rewritten.
      const customContent = [
        '1. **自定义团队规范**：',
        '   - 仅使用内部工单系统协同。',
        '2. **代码质量红线**：',
        '   - 所有改动必须双人 Review。',
      ].join('\n');
      const customTs = '2026-11-11T11:11:11.000Z';
      db.prepare('UPDATE workbench_agent_templates SET content = ?, updated_at = ? WHERE id = ?').run(
        customContent,
        customTs,
        GLOBAL_AGENT_TEMPLATE_ID,
      );
      agentsRepository.ensureDefaultTemplatesSeeded();
      const customRow = agentsRepository.getGlobalTemplate();
      assert.equal(customRow.content, customContent);
      assert.equal(customRow.updatedAt, customTs);

      // Case 4: Legacy MCP text inside fenced code blocks or reused header without shipped bullets stays untouched.
      const fencedAndCustomHeader = [
        '```markdown',
        '2. **自主维护子任务看板（`friday-tasks` MCP）**：',
        '   - 接手项目需求后，先调用 `list_tasks` / `get_task` 查阅项目目标、现有子任务与关联仓库；',
        '```',
        '2. **自主维护子任务看板（`friday-tasks` MCP）**：',
        '   - 这是用户自写条目，不含任何历史默认 MCP 规则。',
      ].join('\n');
      assert.equal(
        agentsRepository.migrateLegacyGlobalTemplateContent(fencedAndCustomHeader),
        fencedAndCustomHeader,
      );

      // Case 5: Early 1/2-numbered coordinator variant + CRLF preservation + already-current default idempotency.
      const earlyCrlf = [
        '1. **项目与子任务看板维护（`friday-tasks` MCP）**：',
        '   - 接手项目需求后，先用 `list_tasks` / `get_task` 查看项目目标、现有子任务与关联仓库；',
        '   - **多步或独立需求自主建卡**：领到多步/独立研发需求时，由执行 Agent 自主调用 `create_task`（传入 `parentId` 与 `assigneeAgentId`）拆解子任务，并按进展用 `update_task` 登记进度与勾选题单；**几分钟的小微调不刷屏建碎片卡片**；',
        '   - **验收流转（5 态看板）**：任务自测验证完成后，将子任务状态推进到 **`in_review`（待验收）**（状态流：`todo` → `in_progress` → `in_review` → `done`），产出关键文件/报告时调用 `attach_task_artifact` 挂载；',
        '   - **项目结项沉淀（`SUMMARY.md`）**：项目结项时，将改动清单、关键决策与排查入口沉淀进对应项目目录文档（如 `SUMMARY.md`），并将跨项目可复用经验写入个人 `memory.md`。',
        '2. **团队沟通（`friday-group` MCP，项目群优先）**：',
        '   - **项目内协作默认走项目专属群（`project:<nodeId>:<taskId>`）**：凡属于具体项目的派活、进度同步、交付汇报、阻塞求助与跨人协作，一律优先发到对应项目群，并在正文 `@成员名`（同时可在 `mentions` 传精准成员标识）唤醒目标同事，保持全项目上下文对老板和团队 100% 透明，并携带你的 `sessionId`；',
        '   - **单聊（`dm:...`）与总群（`group`）**：透明 1v1 单聊仅用于不属于具体项目的零散私聊；总工作群仅用于跨项目全局同步或重大事项汇报；',
        '   - 仅在需要老板拍板、审批或存在阻塞异常时才 `@用户` 或设置 `needsUserAttention=true`。',
      ].join('\r\n');
      const earlyMigrated = agentsRepository.migrateLegacyGlobalTemplateContent(earlyCrlf);
      assert.ok(earlyMigrated.includes('1. **自主维护子任务看板（`friday task` CLI · 详见 `friday-cli` skill）**：\r\n'));
      assert.ok(earlyMigrated.includes('2. **透明沟通规范（`friday chat` CLI · 项目群优先 · 结构化 @）**：\r\n'));
      assert.equal(earlyMigrated.includes('\n') && !earlyMigrated.replace(/\r\n/g, '').includes('\n'), true);
      assert.equal(agentsRepository.migrateLegacyGlobalTemplateContent(earlyMigrated), earlyMigrated);
      assert.equal(
        agentsRepository.migrateLegacyGlobalTemplateContent(DEFAULT_GLOBAL_AGENT_TEMPLATE_CONTENT),
        DEFAULT_GLOBAL_AGENT_TEMPLATE_CONTENT,
      );
    } finally {
      db.close();
    }
  });

  it('idempotently migrates existing employee AGENTS.md files during startup sync while preserving persona, custom rules, CRLF, mirrors, safety guards, and memory.md', async () => {
    const tmpRoot = createTempDir('friday-v371-agent-migration-');
    const { db, agentsRepository, tasksRepository } = createMemoryDb();
    try {
      const agentsRoot = path.join(tmpRoot, 'agents');
      fs.mkdirSync(agentsRoot, { recursive: true });

      // 1. Legacy LF employee with Pokémon persona block, Chinese-comma MCP sections, custom rules, managed CLAUDE.md mirror, and memory.md.
      const engLegacyDir = path.join(agentsRoot, 'eng-legacy');
      fs.mkdirSync(engLegacyDir, { recursive: true });
      const engAgentsPath = path.join(engLegacyDir, 'AGENTS.md');
      const engMemoryPath = path.join(engLegacyDir, 'memory.md');
      const engClaudeMirrorPath = path.join(engLegacyDir, 'CLAUDE.md');
      const engHandwrittenGeminiPath = path.join(engLegacyDir, 'GEMINI.md');
      fs.writeFileSync(engAgentsPath, LEGACY_EMPLOYEE_COMMA_VARIANT, 'utf8');
      fs.writeFileSync(engMemoryPath, '# 个人记忆\n\n- 严禁修改我。\n', 'utf8');
      fs.writeFileSync(
        engClaudeMirrorPath,
        `<!-- friday:managed-rules-mirror:AGENTS.md -->\n\n${LEGACY_EMPLOYEE_COMMA_VARIANT}`,
        'utf8',
      );
      fs.writeFileSync(engHandwrittenGeminiPath, '# 手写 Gemini 规则\n', 'utf8');
      fs.utimesSync(engMemoryPath, 100, 100);

      agentsRepository.createAgent({
        id: 'eng-legacy',
        nodeId: 'node-self',
        name: '工程 1 号',
        provider: 'claude',
        avatarPokemonId: 9,
        workspaceDir: engLegacyDir,
        launchCwd: engLegacyDir,
        status: 'active',
      });

      // 2. Legacy Windows CRLF + BOM employee
      const winLegacyDir = path.join(agentsRoot, 'eng-win');
      fs.mkdirSync(winLegacyDir, { recursive: true });
      const winAgentsPath = path.join(winLegacyDir, 'AGENTS.md');
      const winCrlfContent = `\uFEFF${LEGACY_EMPLOYEE_COMMA_VARIANT.replace(/eng-legacy/g, 'eng-win').replace(/\n/g, '\r\n')}`;
      fs.writeFileSync(winAgentsPath, winCrlfContent, 'utf8');
      agentsRepository.createAgent({
        id: 'eng-win',
        nodeId: 'node-self',
        name: '工程 Win',
        provider: 'codex',
        avatarPokemonId: 9,
        workspaceDir: winLegacyDir,
        launchCwd: winLegacyDir,
        status: 'active',
      });

      // 3. Path-mismatch employee (workspaceDir outside agents/<id>) MUST be skipped.
      const outsideDir = path.join(tmpRoot, 'external-workspace');
      fs.mkdirSync(outsideDir, { recursive: true });
      const outsideAgentsPath = path.join(outsideDir, 'AGENTS.md');
      fs.writeFileSync(outsideAgentsPath, LEGACY_EMPLOYEE_COMMA_VARIANT, 'utf8');
      agentsRepository.createAgent({
        id: 'eng-outside',
        nodeId: 'node-self',
        name: '外部目录测试',
        provider: 'claude',
        avatarPokemonId: 9,
        workspaceDir: outsideDir,
        launchCwd: outsideDir,
        status: 'active',
      });

      // 4. Symlinked AGENTS.md employee MUST be skipped (POSIX).
      const symlinkDir = path.join(agentsRoot, 'eng-symlink');
      const symlinkTarget = path.join(tmpRoot, 'symlink-target.md');
      if (process.platform !== 'win32') {
        fs.mkdirSync(symlinkDir, { recursive: true });
        fs.writeFileSync(symlinkTarget, LEGACY_EMPLOYEE_COMMA_VARIANT, 'utf8');
        fs.symlinkSync(symlinkTarget, path.join(symlinkDir, 'AGENTS.md'));
        agentsRepository.createAgent({
          id: 'eng-symlink',
          nodeId: 'node-self',
          name: '软链安全测试',
          provider: 'claude',
          avatarPokemonId: 9,
          workspaceDir: symlinkDir,
          launchCwd: symlinkDir,
          status: 'active',
        });
      }

      // 5. Missing AGENTS.md employee MUST NOT throw or block sync.
      const missingDir = path.join(agentsRoot, 'eng-missing');
      fs.mkdirSync(missingDir, { recursive: true });
      agentsRepository.createAgent({
        id: 'eng-missing',
        nodeId: 'node-self',
        name: '缺失文档测试',
        provider: 'claude',
        avatarPokemonId: 9,
        workspaceDir: missingDir,
        launchCwd: missingDir,
        status: 'active',
      });

      const agentsService = createAgentsService({
        workbenchRoot: tmpRoot,
        nodeId: 'node-self',
        agentsRepository,
        tasksRepository,
      });

      const firstSync = await agentsService.syncExistingAgentsPokemonPersonas();
      assert.ok(firstSync.syncedAgentIds.includes('eng-legacy'));
      assert.ok(firstSync.syncedAgentIds.includes('eng-win'));
      assert.equal(firstSync.syncedAgentIds.includes('eng-outside'), false);
      assert.equal(firstSync.syncedAgentIds.includes('eng-symlink'), false);
      assert.equal(firstSync.syncedAgentIds.includes('eng-missing'), false);

      // Verify eng-legacy AGENTS.md content
      const migratedEng = fs.readFileSync(engAgentsPath, 'utf8');
      assert.ok(migratedEng.includes('<!-- friday:pokemon-persona:start -->'));
      assert.ok(migratedEng.includes('#0009` 水箭龟'));
      assert.ok(migratedEng.includes('- **人员 ID**：`eng-legacy`'));
      assert.ok(migratedEng.includes('2. **自主维护子任务看板（`friday task` CLI · 详见 `friday-cli` skill）**：'));
      assert.ok(migratedEng.includes('3. **透明沟通规范（`friday chat` CLI · 项目群优先 · 结构化 @）**：'));
      assert.ok(migratedEng.includes('   - **个人交付习惯**：改动前先看边界规则。'));
      assert.ok(migratedEng.includes('## 个人补充规则\n\n- 严禁跳过 `oxlint` 和 `tsc` 自测直接提审。'));
      assert.equal(migratedEng.includes('friday-tasks` MCP'), false);
      assert.equal(migratedEng.includes('friday-group` MCP'), false);
      assert.equal(migratedEng.includes('\r\n'), false);

      // Managed CLAUDE.md mirror refreshed; hand-written GEMINI.md and memory.md completely untouched.
      const mirrorContent = fs.readFileSync(engClaudeMirrorPath, 'utf8');
      assert.ok(mirrorContent.includes('friday task list'));
      assert.equal(mirrorContent.includes('friday-tasks` MCP'), false);
      assert.equal(fs.readFileSync(engHandwrittenGeminiPath, 'utf8'), '# 手写 Gemini 规则\n');
      assert.equal(fs.readFileSync(engMemoryPath, 'utf8'), '# 个人记忆\n\n- 严禁修改我。\n');
      assert.equal(fs.statSync(engMemoryPath).mtimeMs, 100_000);

      // Verify eng-win preserved UTF-8 BOM and strict CRLF endings.
      const migratedWin = fs.readFileSync(winAgentsPath, 'utf8');
      assert.equal(migratedWin.startsWith('\uFEFF'), true);
      assert.ok(migratedWin.includes('2. **自主维护子任务看板（`friday task` CLI · 详见 `friday-cli` skill）**：\r\n'));
      assert.equal(migratedWin.replace(/\r\n/g, '').includes('\n'), false);

      // Verify path mismatch & symlink targets were never modified.
      assert.equal(fs.readFileSync(outsideAgentsPath, 'utf8'), LEGACY_EMPLOYEE_COMMA_VARIANT);
      if (process.platform !== 'win32') {
        assert.equal(fs.readFileSync(symlinkTarget, 'utf8'), LEGACY_EMPLOYEE_COMMA_VARIANT);
      }

      // Second run MUST be strictly idempotent with zero disk writes (mtime unchanged).
      fs.utimesSync(engAgentsPath, 200, 200);
      fs.utimesSync(winAgentsPath, 200, 200);
      const secondSync = await agentsService.syncExistingAgentsPokemonPersonas();
      assert.deepEqual(secondSync.syncedAgentIds, []);
      assert.equal(fs.statSync(engAgentsPath).mtimeMs, 200_000);
      assert.equal(fs.statSync(winAgentsPath).mtimeMs, 200_000);
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('triggers both __global__ DB migration and existing employee AGENTS.md migration via ensureStartupCoordinator()', async () => {
    const tmpRoot = createTempDir('friday-v371-startup-migration-');
    const { db, agentsRepository, tasksRepository } = createMemoryDb();
    try {
      const agentsRoot = path.join(tmpRoot, 'agents');
      const legacyCoordDir = path.join(agentsRoot, 'coord-legacy');
      fs.mkdirSync(legacyCoordDir, { recursive: true });
      const legacyCoordAgentsPath = path.join(legacyCoordDir, 'AGENTS.md');
      fs.writeFileSync(
        legacyCoordAgentsPath,
        LEGACY_EMPLOYEE_COMMA_VARIANT.replace(/eng-legacy/g, 'coord-legacy'),
        'utf8',
      );
      agentsRepository.createAgent({
        id: 'coord-legacy',
        nodeId: 'node-self',
        name: '星期五',
        isCoordinator: true,
        provider: 'claude',
        avatarPokemonId: 493,
        workspaceDir: legacyCoordDir,
        launchCwd: legacyCoordDir,
        status: 'active',
      });
      db.prepare(
        'INSERT INTO workbench_agent_templates (id, content, created_at, updated_at) VALUES (?, ?, ?, ?)',
      ).run(
        GLOBAL_AGENT_TEMPLATE_ID,
        LEGACY_TEMPLATE_V30_USER_GLOBAL,
        '2026-10-01T00:00:00.000Z',
        '2026-10-01T00:00:00.000Z',
      );

      const agentsService = createAgentsService({
        workbenchRoot: tmpRoot,
        nodeId: 'node-self',
        agentsRepository,
        tasksRepository,
      });

      const startup = await agentsService.ensureStartupCoordinator();
      assert.deepEqual(startup.createdAgentIds, []);
      assert.ok(startup.syncedPersonaAgentIds.includes('coord-legacy'));
      assert.equal(agentsRepository.getGlobalTemplate().content.includes('friday-tasks` MCP'), false);
      assert.ok(agentsRepository.getGlobalTemplate().content.includes('friday chat send'));
      assert.equal(fs.readFileSync(legacyCoordAgentsPath, 'utf8').includes('friday-group` MCP'), false);
      assert.ok(fs.readFileSync(legacyCoordAgentsPath, 'utf8').includes('friday task list'));

      // Second startup call is strictly idempotent.
      const secondStartup = await agentsService.ensureStartupCoordinator();
      assert.deepEqual(secondStartup.syncedPersonaAgentIds, []);
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('idempotently migrates existing project tasks/<id>/AGENTS.md files (brief 2-line and multi-line) while preserving other sections, CRLF, safety guards, memory.md, and README.md', async () => {
    const tmpRoot = createTempDir('friday-v371-project-migration-');
    const { db, agentsRepository, tasksRepository } = createMemoryDb();
    try {
      const tasksRoot = path.join(tmpRoot, 'tasks');
      fs.mkdirSync(tasksRoot, { recursive: true });

      // 1. Brief 2-line project (already in SQLite before upgrade)
      const briefDir = path.join(tasksRoot, 'proj-brief');
      fs.mkdirSync(briefDir, { recursive: true });
      const briefAgentsPath = path.join(briefDir, 'AGENTS.md');
      const briefReadmePath = path.join(briefDir, 'README.md');
      const briefMemoryPath = path.join(briefDir, 'memory.md');
      fs.writeFileSync(briefAgentsPath, LEGACY_PROJECT_BRIEF_2LINE, 'utf8');
      fs.writeFileSync(briefReadmePath, '# 任务：Agent 任务管理系统\n\n原始 README。\n', 'utf8');
      fs.writeFileSync(briefMemoryPath, '# 项目共用记忆\n\n- 原始坑点。\n', 'utf8');
      fs.utimesSync(briefReadmePath, 100, 100);
      fs.utimesSync(briefMemoryPath, 100, 100);
      tasksRepository.createTask({
        id: 'proj-brief',
        nodeId: 'node-self',
        title: 'Agent 任务管理系统',
        status: 'in_progress',
        priority: 'high',
        taskDir: briefDir,
      });

      // 2. Multi-line project with CRLF + BOM + custom sub-bullet & custom top-level bullet
      const multiDir = path.join(tasksRoot, 'proj-multi');
      fs.mkdirSync(multiDir, { recursive: true });
      const multiAgentsPath = path.join(multiDir, 'AGENTS.md');
      fs.writeFileSync(
        multiAgentsPath,
        `\uFEFF${LEGACY_PROJECT_MULTILINE.replace(/\n/g, '\r\n')}`,
        'utf8',
      );
      fs.writeFileSync(path.join(multiDir, 'README.md'), '# 多行看板模板项目\n', 'utf8');

      // 3. Ordinary project without AGENTS.md MUST NOT create AGENTS.md.
      const noAgentsDir = path.join(tasksRoot, 'proj-no-agents');
      fs.mkdirSync(noAgentsDir, { recursive: true });
      fs.writeFileSync(path.join(noAgentsDir, 'README.md'), '# 无 AGENTS 项目\n', 'utf8');

      // 4. External mounted repo project MUST NOT have its AGENTS.md modified.
      const externalRepoDir = path.join(tmpRoot, 'external-repo');
      fs.mkdirSync(externalRepoDir, { recursive: true });
      const externalAgentsPath = path.join(externalRepoDir, 'AGENTS.md');
      fs.writeFileSync(externalAgentsPath, LEGACY_PROJECT_BRIEF_2LINE, 'utf8');
      tasksRepository.createTask({
        id: 'proj-external',
        nodeId: 'node-self',
        title: '外部挂载仓',
        status: 'in_progress',
        priority: 'medium',
        taskDir: externalRepoDir,
      });

      // 5. Symlinked project AGENTS.md MUST be skipped (POSIX).
      const symlinkProjDir = path.join(tasksRoot, 'proj-symlink');
      const symlinkTarget = path.join(tmpRoot, 'proj-symlink-target.md');
      if (process.platform !== 'win32') {
        fs.mkdirSync(symlinkProjDir, { recursive: true });
        fs.writeFileSync(symlinkTarget, LEGACY_PROJECT_BRIEF_2LINE, 'utf8');
        fs.symlinkSync(symlinkTarget, path.join(symlinkProjDir, 'AGENTS.md'));
        fs.writeFileSync(path.join(symlinkProjDir, 'README.md'), '# 软链项目\n', 'utf8');
      }

      // 6. Project whose AGENTS.md has custom content only (no shipped MCP bullets) MUST remain untouched.
      const customProjDir = path.join(tasksRoot, 'proj-custom');
      fs.mkdirSync(customProjDir, { recursive: true });
      const customProjAgentsPath = path.join(customProjDir, 'AGENTS.md');
      const customProjAgentsContent = [
        '# 自定义项目',
        '',
        '## 协作与状态维护（MCP）',
        '',
        '- 这是完全自定义的协作说明，未使用任何历史默认 MCP 模板。',
        '',
        '```markdown',
        '## 协作与状态维护（MCP）',
        '- **跨会话沟通与汇报（`friday-group` MCP）**：使用 `send_group_message` 同步进展；调用 `list_group_members`。',
        '```',
        '',
      ].join('\n');
      fs.writeFileSync(customProjAgentsPath, customProjAgentsContent, 'utf8');
      fs.writeFileSync(path.join(customProjDir, 'README.md'), '# 自定义项目\n', 'utf8');
      fs.utimesSync(customProjAgentsPath, 150, 150);

      const tasksService = createTasksService({
        workbenchRoot: tmpRoot,
        repository: tasksRepository,
        agentsRepository,
        nodeId: 'node-self',
        nodeName: 'Test-Mac',
        platform: 'darwin',
      });

      const first = await tasksService.migrateLegacyTasksToDatabase();
      assert.deepEqual(first.migratedAgentsTaskIds.sort(), ['proj-brief', 'proj-multi']);

      // Verify brief 2-line project migration
      const migratedBrief = fs.readFileSync(briefAgentsPath, 'utf8');
      assert.ok(migratedBrief.includes('## 协作与状态维护（friday CLI）'));
      assert.ok(migratedBrief.includes('friday chat send'));
      assert.ok(migratedBrief.includes('friday chat members'));
      assert.ok(migratedBrief.includes('friday task get proj-brief'));
      assert.ok(migratedBrief.includes('friday task list --parent proj-brief'));
      assert.ok(migratedBrief.includes('friday task create --parent proj-brief --assignee <agentId>'));
      assert.ok(migratedBrief.includes('friday task attach <taskId> --path <path>'));
      assert.equal(migratedBrief.includes('## 协作与状态维护（MCP）'), false);
      assert.equal(migratedBrief.includes('send_group_message'), false);
      assert.equal(migratedBrief.includes('attach_task_artifact'), false);
      // Other sections 100% preserved
      assert.ok(migratedBrief.includes('## 任务目标\n\n验证任务驱动的多仓库工作方式。'));
      assert.ok(migratedBrief.includes('## 目录与工作区约定\n\n- 业务代码仓位于 `/tmp/wb`。'));
      assert.ok(migratedBrief.includes('## 终端输出排版纪律与确认红线\n\n- 数字区间一律使用全角'));
      assert.ok(migratedBrief.includes('## 自定义排障备忘\n\n- 生产端口固定 3001。'));
      assert.equal(migratedBrief.includes('\r\n'), false);

      // README.md and memory.md completely untouched
      assert.equal(fs.readFileSync(briefReadmePath, 'utf8'), '# 任务：Agent 任务管理系统\n\n原始 README。\n');
      assert.equal(fs.readFileSync(briefMemoryPath, 'utf8'), '# 项目共用记忆\n\n- 原始坑点。\n');
      assert.equal(fs.statSync(briefReadmePath).mtimeMs, 100_000);
      assert.equal(fs.statSync(briefMemoryPath).mtimeMs, 100_000);

      // Verify multi-line CRLF + BOM project migration & custom bullet preservation
      const migratedMulti = fs.readFileSync(multiAgentsPath, 'utf8');
      assert.equal(migratedMulti.startsWith('\uFEFF'), true);
      assert.ok(migratedMulti.includes('## 协作与自主维护子任务看板规范（`friday` CLI）\r\n'));
      assert.ok(migratedMulti.includes('friday task get proj-multi'));
      assert.ok(migratedMulti.includes('  - **自定义看板约定**：高优缺陷需在描述中附复现命令。\r\n'));
      assert.ok(migratedMulti.includes('- **自定义协作条款**：每周五晚归档周报。\r\n'));
      assert.ok(migratedMulti.includes('## 终端输出排版纪律与确认红线\r\n\r\n- 保留已有未提交改动。'));
      assert.equal(migratedMulti.includes('send_group_message'), false);
      assert.equal(migratedMulti.includes('create_task'), false);
      assert.equal(migratedMulti.replace(/\r\n/g, '').includes('\n'), false);

      // Safety checks: missing AGENTS.md not created, external repo & symlink & custom untouched
      assert.equal(fs.existsSync(path.join(noAgentsDir, 'AGENTS.md')), false);
      assert.equal(fs.readFileSync(externalAgentsPath, 'utf8'), LEGACY_PROJECT_BRIEF_2LINE);
      if (process.platform !== 'win32') {
        assert.equal(fs.readFileSync(symlinkTarget, 'utf8'), LEGACY_PROJECT_BRIEF_2LINE);
      }
      assert.equal(fs.readFileSync(customProjAgentsPath, 'utf8'), customProjAgentsContent);
      assert.equal(fs.statSync(customProjAgentsPath).mtimeMs, 150_000);

      // Second run MUST be strictly idempotent with zero disk writes (mtime unchanged).
      fs.utimesSync(briefAgentsPath, 250, 250);
      fs.utimesSync(multiAgentsPath, 250, 250);
      const second = await tasksService.migrateLegacyTasksToDatabase();
      assert.deepEqual(second.migratedAgentsTaskIds, []);
      assert.equal(fs.statSync(briefAgentsPath).mtimeMs, 250_000);
      assert.equal(fs.statSync(multiAgentsPath).mtimeMs, 250_000);
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
