<p align="center">
  <img src="./docs/banner.svg" alt="FRIDAY" width="100%" />
</p>

<p align="center">
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

把常驻的 `AGY`、`Claude Code`、`Codex` 组织成跨机协作的 AI 团队（Mac + Windows），自带真实 Token 宝可梦养成进化、项目群聊、飞书双向桥接与三大内置 MCP。

## 核心能力

- **常驻员工与宝可梦养成** — 每位员工绑定独立托管终端、`AGENTS.md`/`memory.md`、真实非缓存 Token 升级、GBA 像素进化演出（可按 `B` 取消）及 1,025 全图鉴。
- **Mac + Win 多机互联** — 多节点配对协同，断网本地自治可用，联网通过 WebSocket 实时聚合状态与消息。
- **项目看板与 82 枚道馆徽章** — 5 态看板、单 PM 成员协作、1–9 世代像素道馆徽章、跨节点浏览并关联电脑任意目录。
- **多频道群聊与飞书桥接** — 总群、全局不可变 UUID 项目群、1v1 单聊、`@` 精准唤醒与忙碌排队、飞书群 1:1 双向同步。
- **全站拼音 + 模糊搜索** — 支持全拼、首字母、中拼混搜、子序列与拼写容错，覆盖图鉴、选人、群聊、看板与文件树。
- **Tauri 桌面托盘伴侣** — macOS / Windows 红白精灵球托盘应用，点击系统通知直达对应频道。

## 快速开始

需要 **Node.js 22+**。

```bash
git clone https://github.com/TeenLucifer/friday.git
cd friday && npm install
npm run dev
```

生产模式（默认 `http://127.0.0.1:3001`）与 Tauri 桌面端：

```bash
npm run build && npm run server
cd desktop && npm install && npm run dev
```

## 内置 MCP

| 服务 | 接口路径 | 用途 |
| --- | --- | --- |
| `friday-agents` | `/mcp/agents` | 人员、职能与项目成员管理 |
| `friday-tasks` | `/mcp/tasks` | 项目、子任务、状态与产物读写 |
| `friday-group` | `/mcp/group` | 频道消息收发与 `@` 唤醒 |

## 开源协议

`AGPL-3.0-or-later` · [LICENSE](./LICENSE) · [NOTICE](./NOTICE)

<sub>Co-built by <a href="https://github.com/TeenLucifer">@TeenLucifer</a> & FRIDAY.</sub>
