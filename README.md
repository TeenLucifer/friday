<p align="center">
  <img src="./docs/banner.svg" alt="FRIDAY" width="100%" />
</p>

<p align="center">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

Run persistent `AGY`, `Claude Code`, and `Codex` agents as a cross-machine team (Mac + Windows), with real-token Pokémon progression, project group chats, Feishu IM bridge, and built-in MCP servers.

## What it does

- **Persistent Agents & Pokémon Progression** — Each agent owns a managed CLI session, `AGENTS.md`/`memory.md`, real non-cached token EXP, GBA evolution cutscenes (press `B` to cancel), and a 1,025 Pokédex.
- **Multi-Node Mac + Win Mesh** — Pair local and remote machines; each node runs autonomously offline and syncs live over WebSocket when connected.
- **Project Kanban & 82 Gym Badges** — 5-state board, single-PM team bindings, Gen 1–9 pixel Gym Badges, and cross-node arbitrary directory linking.
- **Group Chat & Feishu Bridge** — Main group, immutable UUID project rooms, 1v1 DMs, `@` terminal wakeups with busy queueing, and two-way Feishu sync.
- **Pinyin + Fuzzy Search** — Full pinyin, initials, mixed Chinese/pinyin, subsequence, and 1-edit typo search across every picker, board, chat, and file tree.
- **Tauri Tray App** — Native macOS and Windows Poké Ball tray companion that jumps straight to channels from OS notifications.

## Quick Start

Requires **Node.js 22+**.

```bash
git clone https://github.com/TeenLucifer/friday.git
cd friday && npm install
npm run dev
```

Production server (`http://127.0.0.1:3001`) and Tauri desktop companion:

```bash
npm run build && npm run server
cd desktop && npm install && npm run dev
```

## MCP Endpoints

| Server | Endpoint | Scope |
| --- | --- | --- |
| `friday-agents` | `/mcp/agents` | Team roster, roles, and project membership |
| `friday-tasks` | `/mcp/tasks` | Projects, subtasks, status, and artifacts |
| `friday-group` | `/mcp/group` | Channels, messages, and `@` wakeups |

## License

`AGPL-3.0-or-later` · [LICENSE](./LICENSE) · [NOTICE](./NOTICE)

<sub>Co-built by <a href="https://github.com/TeenLucifer">@TeenLucifer</a> & FRIDAY.</sub>
