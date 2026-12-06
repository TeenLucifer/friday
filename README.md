# FRIDAY

**FRIDAY 2.0** 是一个面向多 Agent 协同研发的分布式工作台（Web + Tauri 桌面伴侣），将**持久化人员（Agent）、项目看板、多频道群聊与跨机同步、托管 CLI 终端、以及三大内置 MCP 服务**整合在统一界面中。

## 核心能力

- **持久化团队（Agents）**：按「人 = 会话」管理常驻成员，提供两层模板（全局准则 + 职能模板）自动生成个人 `AGENTS.md` / `memory.md`，支持宝可梦头像与跨节点聚合。
- **项目与任务看板（Projects & Kanban）**：支持多节点项目管理、子任务拆解、单 PM 与成员绑定、仓库关联、以及像素道馆徽章自定义。
- **多频道聊天与自动唤醒（Group Chat）**：内置总工作群、项目群与 1v1 单聊，支持 `@` 精准唤醒托管终端、忙碌排队防撞车、以及基于 `/ws/group-sync` 的跨机双向同步与断网本地可用。
- **托管 CLI 终端（Managed PTY）**：基于 `node-pty` + xterm.js 统一托管 AGY、Claude Code、Codex 等交互式终端，支持后台保活、热池 LRU 休眠、以及实时忙碌态检测。
- **内置 MCP 服务**：通过 Streamable HTTP 暴露 `friday-agents`（`/mcp/agents`）、`friday-tasks`（`/mcp/tasks`）、`friday-group`（`/mcp/group`），支持 Agent 自主读写项目、人员与频道消息。
- **多机分布式互联**：支持 Mac / Windows 等多台机器配对互访，各节点自治管理本机人员、项目、仓库与终端。
- **桌面伴侣（Tauri）**：位于 `desktop/`，提供系统托盘与独立桌面窗口体验。

## 目录结构

```text
friday/
  src/           # React + TypeScript + Vite 前端工作台（Dockview、看板、团队、聊天、终端）
  server/        # Node.js + Express + WebSocket + SQLite 后端与三大 MCP 服务
  shared/        # 前后端共享类型与工具
  desktop/       # Tauri 桌面伴侣（Rust + 前端壳）
  public/        # 静态资源、PWA manifest 与像素图标
  scripts/       # 启动与运维脚本
```

## 快速开始

需要 **Node.js 22+**。

```bash
# 安装依赖
npm install

# 开发模式（同时启动后端 tsx 与前端 Vite）
npm run dev

# 生产构建（前端 dist/ + 后端 dist-server/）
npm run build

# 启动构建后的服务（默认 http://127.0.0.1:3001）
npm run server
```

## 常用校验命令

```bash
npm run typecheck    # 前后端 TypeScript 类型检查
npm test             # 后端测试（node:test + tsx）
npm run test:client  # 前端单测（Vitest）
npm run lint         # oxlint 静态检查（src/ + server/）
```

## 开源许可与致谢

本项目遵循 **GNU Affero General Public License v3.0 or later（AGPL-3.0-or-later）** 协议。完整许可条款与上游致谢请参阅 [LICENSE](./LICENSE) 与 [NOTICE](./NOTICE)。
