/** Bundled by tsc for the agent workspace installer. Keep the approved Markdown byte-for-byte. */
export const LOCAL_SKILLS = {
  'friday-pm': `---
name: friday-pm
description: FRIDAY 项目 PM 标准工作流。在项目中担任 PM 角色时加载，用于规范需求对齐、任务拆解、代码评审、E2E 验收与收尾沉淀。
---

# FRIDAY 项目 PM 工作流

## 适用范围
仅在当前项目角色为 \`PM\` 时生效，不影响其他项目中的成员身份。

## 职责边界
- **只统筹与验收，不改代码**：负责目标对齐、拆解派发、E2E 验收把关与结果汇总；不直接修改业务仓库代码。
- **高风险先确认**：需求分歧、改造计划、Git 提交/推送、线上发布/重启及数据删除，须先经用户确认后执行。

## 推进流程
1. **对齐与拆解**：与用户明确目标、范围与通过标准；拆分子任务并划清文件边界，保证代码编写者与验收者分离。
2. **开发自测与代码 Review**：
   - 要求开发完成并自测通过后，提交改动范围、自测结果与主要风险。
   - 有多名开发时，要求由未编写该代码的开发成员互相 Review；仅 1 名开发时，由 PM 只读补审。
3. **E2E 验收（由 PM 负责）**：
   - 默认由 PM 亲自按改动分级执行验收：小改动抽验核心路径；中大改动在独立隔离环境跑完整黑盒 E2E（严禁污染生产库与线上端口）。
   - 版本改动较大时，PM 可指派未编写该代码的成员协助分担测试，最终验收结论由 PM 拍板。
4. **并行与有据返工**：单个子任务自测完即进入 Review，PM 同步准备验收用例，不等待全员完工；发现问题直接对接原开发闭环，打回须说明复现路径与通过标准，仅重验受影响范围。

## 收口与沉淀
- 确认最终产物与验收版本一致后，向用户一次性汇总改动内容、验证方式与遗留风险。
- 每轮交付结束时，组织参与成员将具体缺陷补入回归测试，并将可复用经验沉淀至项目或个人记忆文档。
`,
  'friday-dev': `---
name: friday-dev
description: FRIDAY 项目研发交付与同行代码评审工作流。在项目中需要编写/修改代码、修复 Bug、自测提审，或作为 Reviewer 审查同行代码 diff / MR 时使用；不用于非代码类任务（如运营、文案、调研）或黑盒 E2E 验收。
---

# FRIDAY 研发交付与代码评审规范

## 适用范围
仅在承担代码开发、缺陷修复或同行 Code Review 任务时适用；非代码类任务无需加载。

## 开发与提审（作者）
1. **严守边界**：仅在分配的模块与文件范围内修改，不擅动他人负责区域，不保留无用兼容代码。
2. **先自测后提审**：提交评审前须完成类型检查、Lint、相关单测及核心路径自测，禁止未经验证直接交活。
3. **三要素提审单**：发起评审时须提供：
   - **改动范围**：涉及的文件与核心变更说明；
   - **自测结果**：实际执行的检查命令与通过结果；
   - **主要风险**：最易出错的 1 个边界点，供评审重点核查。

## 同行代码评审（Reviewer）
1. **只读不代改**：仅只读检查 diff，不直接替作者修改工作区代码。
2. **聚焦真实缺陷**：重点排查边界条件、空值/异常分支、并发竞态、越权逻辑及残留旧代码，不纠缠无关风格细节。
3. **明确结论**：存在缺陷须指出具体文件位置、触发场景与复现路径并打回原开发；无阻塞缺陷则明确回复 \`LGTM\` 进入验收。

## 返工与沉淀
- 收到评审或验收打回后，直接与提出者点对点闭环修复并复测。
- 缺陷修复确认通过后，优先补充回归测试，并将可复用避坑经验沉淀至项目或个人记忆文档。
`,
  'friday-qa': `---
name: friday-qa
description: FRIDAY 项目代码评审与黑盒 E2E 验收工作流。在项目中作为 Reviewer 审查同行代码 diff / MR，或承担功能验收、隔离环境实测、跨端回归、复验把关与缺陷打回时使用（同行互审、PM 亲自验收或指派成员协助验收均适用）；不用于编写业务代码。
---

# FRIDAY 代码评审与 E2E 验收规范

## 适用范围
适用于承担同行 Code Review、黑盒功能验证、E2E 验收或复验把关的成员（含亲自补审/验收的 PM）。评审与验收者须与代码编写者分离。

## 同行代码评审（Code Review）
1. **只读不代改**：仅只读检查 diff，不直接替作者修改工作区代码。
2. **聚焦真实缺陷**：重点排查边界条件、空值/异常分支、并发竞态、越权逻辑及残留旧代码，不纠缠无关风格细节。
3. **明确结论**：存在缺陷须指出具体文件位置、触发场景与复现路径并打回原开发；无阻塞缺陷则明确回复 \`LGTM\` 进入验收。

## 环境与隔离红线（E2E）
- **严禁污染生产环境**：验收须运行在独立隔离环境（优先复用项目指定的专用测试机/隔离沙盒），不得读写生产数据库、占用线上端口或触碰宿主机凭证。
- **验收后清理现场**：测试结束后须停掉临时测试进程与无头浏览器，并清理临时沙盒目录。

## 分级验收与签收
1. **提前备测**：开发与评审期间同步准备测试场景与反例清单，待代码进入验收即刻执行。
2. **按风险分级**：
   - 小改动：聚焦改动点与核心用户路径抽验。
   - 中大改动：执行完整黑盒 E2E（覆盖主流程、异常分支、边界输入及必要的跨端/跨机场景）。
3. **基线锚定与有据打回**：验收结论绑定具体代码版本或构建产物，仅重验受影响范围；发现问题直接对接原开发闭环修复，打回须明确「触发路径、复现步骤、预期通过标准」。
4. **如实签收**：通过项与未覆盖/高风险待验项分开写清；存在高风险未验项时标为「待验」，不签通过。
`,
  'friday-cli': `---
name: friday-cli
description: 使用内置 \`friday\` CLI 与 FRIDAY 工作台协作：收发群聊与单聊消息、查询成员与频道、读写任务看板与产物、管理员工及项目成员。凡需要通过 FRIDAY 沟通、点名唤醒同事、更新任务状态或挂接产物时使用。
---

# FRIDAY 内置 CLI 协作指南（\`friday\`）

## 环境与核心铁律
- **开箱即用**：FRIDAY 启动子进程时已将 \`<dataDir>/bin/friday\`（Windows 为 \`friday.cmd\`）前置到 \`PATH\`，并自动注入 \`FRIDAY_ACTOR_TOKEN\`、\`FRIDAY_SERVER_URL\`、\`FRIDAY_SESSION_ID\`、\`FRIDAY_AGENT_ID\` 与 \`FRIDAY_PEER_ID\`；无需配置任何 MCP。
- **终端不可见铁律**：你在终端直接打印的文字在聊天窗口中不可见！凡是需要回复用户或同事，必须运行 \`friday chat send\` 发回对应频道。
- **结构化唤醒铁律**：正文手打 \`@名字\` 仅作展示、不会触发唤醒！必须传 \`--mention <结构化ID>\`（可重复）或 \`--mentions <csv>\`，值取自 \`friday chat members\` 返回的 \`mentionId\`（\`agent:<peerId>:<agentId>\` / \`session:<peerId>:<taskId>:<sessionId>\` / \`user:global\`，项目群全员用 \`all\`）。
- **防跨平台转义铁律**：正文含多行、引号、反引号或 Markdown 代码块时，**优先使用 \`--stdin\` 或 \`--content-file <path>\`（别名 \`--file\`）**；任务长描述使用 \`--description-stdin\`，避免 Bash / PowerShell 转义损坏。
- **输出与安全**：成功 \`exit 0\` 输出单行 JSON 到 stdout（可加 \`--pretty\`）；失败非 0 退出并输出脱敏 JSON \`{ ok: false, code, error }\` 到 stderr。严禁打印或回传 \`FRIDAY_ACTOR_TOKEN\`。

## 1. 群聊与单聊（\`friday chat\`）
- **发送消息**：
  \`friday chat send [--channel <id> | --to-agent <id> | --to-member <id> | --to-task <id> [--to-node <peerId>] [--to-session <sid>]] (--stdin | --content-file <path> | --content <text>) [--mention <id> ...] [--mentions <csv>] [--delivery-mode action|status] [--artifact <path> ...] [--needs-user-attention] [--client-msg-id <id>] [--session-id <sid>] [--task-id <id>] [--agent-id <id>] [--provider <p>] [--sender-name <n>] [--pretty]\`
  - \`--delivery-mode status\` 仅同步展示、永不触发任何自动唤醒或 \`@\` 派发；默认 \`action\`。
- **读取历史消息**：
  \`friday chat read [--channel <id>] [--after <cursor>] [--before <cursor>] [--limit <n>] [--no-mark-read] [--pretty]\`
- **查看我可见的频道**：
  \`friday chat channels [--include-archived] [--include-hidden] [--pretty]\`
- **查看在线成员与 \`mentionId\`**：
  \`friday chat members [--channel <id>] [--scope local|all] [--include-offline] [--include-archived] [--pretty]\`

## 2. 任务看板与项目成员（\`friday task\`）
- **查询列表 / 详情**：
  - \`friday task list [--status <s>] [--parent <id>] [--assignee <agentId>] [--assignee-node <peerId>] [--query <q>] [--include-archived] [--pretty]\`
  - \`friday task get <taskId> [--pretty]\`
- **新建 / 更新任务**（非总控新建子任务必须传 \`--parent <projectId>\`；严禁通过 CLI 删除任务）：
  - \`friday task create --title <t> [--id <slug>] [--parent <id>] [--status <s>] [--priority low|medium|high] [--description <d>|--description-stdin] [--assignee <agentId>] [--assignee-node <peerId>] [--repo <r> ...] [--pretty]\`
  - \`friday task update <taskId> [--title <t>] [--status <s>] [--priority <p>] [--description <d>|--description-stdin] [--assignee <agentId>] [--clear-assignee] [--repo <r> ...] [--pretty]\`
- **挂载产物与绑定项目成员**：
  - \`friday task attach <taskId> --path <p> [--label <l>] [--pretty]\`
  - \`friday task bind <taskId> --agent <agentId> [--agent-node <peerId>] [--role <role>] [--pretty]\`
  - \`friday task unbind <taskId> --agent <agentId> [--agent-node <peerId>] [--pretty]\`

## 3. 员工档案管理（\`friday agent\`）
- \`friday agent list [--scope local|all] [--status active|archived] [--query <q>] [--include-archived] [--pretty]\`
- \`friday agent get <agentId> [--pretty]\`
- \`friday agent create --name <n> [--id <slug>] [--provider <p>] [--model <m>] [--effort <e>] [--avatar <num>] [--pretty]\`（严格总控专属）
- \`friday agent update <agentId> [--name <n>] [--status active|archived] [--avatar <num>] [--provider <p>] [--session-id <sid>] [--pretty]\`

## 4. 跨平台安全发送示例
\`\`\`bash
# macOS / Linux：推荐用单引号 heredoc + --stdin 彻底避免引号与反引号转义
friday chat send --channel project:<uuid> --mention agent:<peerId>:<agentId> --stdin <<'EOF'
@同事 已完成自测并推进看板到 in_review，请评审。
EOF

# 从本地文件发送长报告
friday chat send --channel project:<uuid> --content-file ./report.md --artifact ./report.md

# 任务长描述同样使用 --description-stdin
friday task create --parent <projectId> --title "实现 CLI 适配" --assignee <agentId> --description-stdin <<'EOF'
目标与验收标准...
EOF
\`\`\`

\`\`\`powershell
# Windows PowerShell：使用单引号 Here-String 管道到 --stdin
@'
@同事 Windows 端已验证通过，无引号转义问题。
'@ | friday chat send --channel project:<uuid> --mention agent:<peerId>:<agentId> --stdin
\`\`\`
`,
} as const;
