# FRIDAY Repository Guidance

本仓库为 **FRIDAY 2.0** 多 Agent 协同工作台（`friday-workbench`）的独立源码仓，包含前端（`src/`）、后端与 MCP 服务（`server/`）、共享代码（`shared/`）以及 Tauri 桌面伴侣（`desktop/`）。

## 模块开发规范

### Backend code (`server/`)

For every task that creates, modifies, refactors, or reviews backend code under `server/`, load and follow `$backend-module-standards` from `.agents/skills/backend-module-standards/SKILL.md`. Apply it only to backend code; do not impose those architecture rules on the frontend.

### Frontend code (`src/`)

For every task that creates, modifies, refactors, or reviews frontend code under `src/`, load and follow `$frontend-module-standards` from `.agents/skills/frontend-module-standards/SKILL.md`. Apply it only to frontend code; do not impose those architecture rules on the backend.

## 目录概览

- `src/modules/`：前端核心业务模块（`group-chat`、`agents`、`tasks`、`sidebar`、`shell`、`project-workspace`、`i18n` 等）
- `server/modules/`：后端业务与 MCP 模块（`agents`、`tasks`、`group-chat`、`nodes`、`websocket`、`database`、`providers` 等）
- `shared/`：前后端共享契约与工具函数
- `desktop/`：Tauri 桌面应用壳（`src-tauri/`）
- `scripts/`：构建提升、启动与运维脚本

## 常用校验命令

- 前端类型检查：`npx tsc --noEmit -p tsconfig.json`
- 后端类型检查：`npx tsc --noEmit -p server/tsconfig.json`
- 后端测试：`npx tsx --tsconfig server/tsconfig.json --test <test-file>`（全量：`npm test`）
- 前端单测：`npx vitest run <test-file>`（全量：`npm run test:client`）
- 代码检查：`npx oxlint <files>`（全量：`npm run lint`）

## 工程约定

- 修改前确认任务边界，禁止越界改动并行同事负责的目录。
- 保留 `LICENSE` 与 `NOTICE` 合规文件。
- 未经明确要求，不执行 `git commit`、`git push` 或重启线上托管服务。
