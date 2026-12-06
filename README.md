<div align="center">

<img src="./public/logo-256.png" width="96" height="96" alt="FRIDAY" />

<h1>FRIDAY</h1>

<p><strong>面向多 Agent 协同研发的分布式团队 OS</strong><br />让每一位常驻 AI 员工拥有持久化身份、宝可梦伙伴养成、专属工作空间与跨机群聊协同。</p>

<p>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0-E53935?style=flat-square" alt="License: AGPL-3.0" /></a>
  <img src="https://img.shields.io/badge/Node.js-22%2B-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 22+" />
  <img src="https://img.shields.io/badge/React_%2B_TypeScript-Vite-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="React + TypeScript" />
  <img src="https://img.shields.io/badge/Desktop-Tauri_2-FFC131?style=flat-square&logo=tauri&logoColor=111827" alt="Tauri Desktop" />
  <img src="https://img.shields.io/badge/Protocol-MCP_Ready-6366F1?style=flat-square" alt="MCP Ready" />
</p>

<p>
  <a href="#核心特性">核心特性</a> ·
  <a href="#架构总览">架构总览</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#桌面端伴侣">桌面端伴侣</a> ·
  <a href="#co-built-with-friday">Co-built with FRIDAY</a>
</p>

</div>

---

## 核心特性

### 1. 持久化 AI 团队 × 宝可梦伙伴养成
- **人 = 托管会话 = 专属空间 = 一只宝可梦伙伴**：每位常驻员工绑定独立 `AGENTS.md` / `memory.md`（由全局准则 + 职能模板自动合成）与可保活的托管 CLI 终端。
- **真实 Token 练级与 GBA 进化演出**：自动采集 `AGY`、`Claude Code`、`Codex` 的真实非缓存 Token（`1 EXP = 10,000 Token`，遵循 `L³` 曲线 Lv.1–100），换会话或压缩上下文经验单调累加永不丢失。达到进化等级自动弹出 4 段式 GBA 像素进化演出（闪白前支持按 **`B`** 键取消），并内置覆盖全部 **1,025 只宝可梦** 的《精灵图鉴》与进化动画预览。

### 2. 项目看板 × 82 枚道馆徽章 × 任意目录关联
- **5 态看板与单 PM 协作**：支持跨节点项目管理、子任务拆解、单 PM + 多成员灵活绑定与归档复盘。
- **1–9 世代像素道馆徽章**：内置全部 9 个地区 82 枚像素道馆徽章自定义项目标识。
- **跨节点任意目录关联**：直接通过文件系统浏览器选取 Mac 或远程 Windows 机器上的任意绝对路径目录关联至项目，一键打开文件树与 Git 状态。

### 3. 多频道群聊 × 飞书双向 IM 桥接
- **总群 · 项目群 · 1v1 单聊**：项目群采用全局不可变 UUID，支持 `@` 精准唤醒对应托管终端与忙碌排队防撞车。
- **原生飞书双向同步**：支持项目群与飞书群 1:1 双向桥接，自动推送角色配色消息卡片，在飞书内直接向团队下达指令并同步回工作台。

### 4. 多机分布式自治与热协同
- **Mac 总控 + Windows 节点配对互联**：各节点本地维护独立 SQLite 与托管 PTY，断网时本机完全自治可用；在线时通过 `/ws/group-sync` 自动聚合全员状态、项目看板与跨机群聊。

### 5. 全站拼音 + 模糊搜索
- 基于 `pinyin-match` + 词首子序列 + 拼写容错，统一覆盖 **精灵图鉴、选精灵/道馆徽章、团队看板、左侧团队栏、项目加人、聊天列表、`@` 提人、任务看板、项目列表、工作区目录与文件树** —— 全拼（`jienigui`）、首字母（`jng` / `xqw` / `gc1`）、多音字、中拼混搜与 1 字符拼写容错全面支持。

### 6. 三大内置 MCP × Tauri 桌面伴侣
- **零配置内置 MCP**：通过 Streamable HTTP 暴露 `friday-agents`（`/mcp/agents`）、`friday-tasks`（`/mcp/tasks`）、`friday-group`（`/mcp/group`），Agent 可自主读写人员、项目与群聊消息。
- **红白精灵球托盘应用**：基于 Tauri 2 的 macOS / Windows 轻量桌面伴侣，常驻系统托盘，点击系统通知直达对应频道。

---

## 架构总览

```mermaid
flowchart LR
  subgraph Clients["交互入口"]
    WEB["Web 工作台 (React + Dockview)"]
    DESK["Tauri 托盘伴侣 (macOS / Windows)"]
    FS["飞书双向 IM 桥接"]
  end

  subgraph Nodes["分布式节点层 (Express + SQLite + node-pty)"]
    HUB["Mac 总控 Hub (端口 3001)"]
    WIN["Windows 远程节点 (本地自治)"]
    MCP["内置 MCP 服务 (friday-agents / tasks / group)"]
    HUB <-->|"/ws/group-sync & 跨节点代理"| WIN
    HUB --- MCP
  end

  subgraph CLIs["托管 AI 员工 (Managed PTY + Token 采集)"]
    AGY["AGY CLI"]
    CC["Claude Code"]
    CX["Codex CLI"]
  end

  WEB <--> HUB
  DESK <--> HUB
  FS <--> HUB
  HUB <--> AGY
  HUB <--> CC
  HUB <--> CX
  WIN <--> AGY
  WIN <--> CC
  WIN <--> CX
```

---

## 目录结构

```text
friday/
├── src/          # React + TypeScript + Vite 前端工作台（Dockview、看板、团队、图鉴、群聊、终端）
├── server/       # Node.js + Express + WebSocket + SQLite 后端与三大 MCP 服务
├── shared/       # 前后端共享类型与工具
├── desktop/      # Tauri 2 跨平台桌面托盘伴侣（macOS / Windows）
├── public/       # 红白精灵球图标、1,025 宝可梦像素图、82 枚道馆徽章与 PWA 资源
└── scripts/      # 启动、构建与运维脚本
```

---

## 快速开始

环境要求：**Node.js 22+**。

```bash
# 1. 安装依赖
npm install

# 2. 开发模式（同时启动后端 tsx 与前端 Vite）
npm run dev

# 3. 生产构建（前端 dist/ + 后端 dist-server/）
npm run build

# 4. 启动生产服务（默认监听 http://127.0.0.1:3001）
npm run server
```

### 桌面端伴侣

位于 [`desktop/`](./desktop/)，需要本机已安装 Rust 工具链与 Tauri 2 依赖：

```bash
cd desktop
npm install

# 开发启动
npm run dev

# 打包 macOS (.app / .dmg)
npm run build:mac

# 打包 Windows (NSIS 安装包)
npm run build:win
```

### 常用校验命令

| 命令 | 说明 |
| --- | --- |
| `npm run typecheck` | 前后端 TypeScript 类型检查 |
| `npm test` | 后端单元测试（`node:test` + `tsx`） |
| `npm run test:client` | 前端单元测试（Vitest） |
| `npm run lint` | `oxlint` 静态代码检查（`src/` + `server/`） |

---

## Co-built with FRIDAY

本项目由 [@TeenLucifer](https://github.com/TeenLucifer) 与常驻 AI 统筹助手 **FRIDAY** 及其多 Agent 工程团队共同设计、研发与演进 —— 从架构拆解、跨机协同、测试验收到这份 README，均在 FRIDAY 工作台内部真实跑通。

## 开源许可

本项目遵循 **GNU Affero General Public License v3.0 or later（AGPL-3.0-or-later）** 协议。完整许可条款与上游致谢请参阅 [LICENSE](./LICENSE) 与 [NOTICE](./NOTICE)。
