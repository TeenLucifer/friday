<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/lakeside-night.png" />
  <img src="./docs/lakeside-day.png" width="100%" alt="FRIDAY · Six pixel companions gathered by the lake" />
</picture>

<h1 align="center">Build something with your AI team</h1>

<p align="center">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

**FRIDAY** is a workspace for AI teammates that runs on your computer. Give each teammate a name, choose their AI engine, and invite them to a project. Talk through ideas in the project chat, follow the work on the board, and open a task to see what the team delivered.

## It’s Friday night and the forecast just changed

Imagine you’re building *Weekend Walks*, a little app that suggests places to explore on foot. Here’s how a conversation in your project chat might go.

> **You**　Looks like rain tomorrow. Can we suggest indoor places? I still want to keep that riverside walk in my favorites.
>
> **Xiaoman · Project lead**　`@Ayan` Swap in indoor suggestions when it rains. Leave favorites alone. `@Paopao` What if someone has location access turned off?
>
> **Paopao**　They can pick a city by hand now. I’ve marked it ready for review. Want to try it on your phone?

Open the **Progress** tab and three of the seven tasks are done. Ayan is working on rainy-day suggestions, and Paopao’s city picker is ready to try.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/weekend-dark.png" />
  <img src="./docs/weekend-light.png" width="100%" alt="The Weekend Walks demo board in Chinese, with six teammates and seven tasks grouped under project lead Xiaoman." />
</picture>

## Pick up where you left off

- **Ask a teammate.** Everyone has their own session. Type `@` in chat and select Ayan to ask how the rainy-day suggestions are coming along. Click his avatar in the conversation to open his terminal.
- **Keep a shared notebook.** Write down “Weather can change suggestions, but never favorites” in the project notes. New teammates can find that decision when they join.
- **Switch engines.** FRIDAY hands off the work to the new engine. When you switch back, pick an earlier conversation by date and topic or start a fresh one.
- **Bring your other computers.** Pair Mac, Windows, and Linux machines to reach teammates, browse files, and check on projects from one workspace. You can also connect a Feishu group chat.

That little Charmander by the lake grows with your team. Teammates earn experience as they work and can evolve as they level up. Want to keep Charmander around? Press <kbd>B</kbd> during evolution.

## Meet your first teammate

Install Git and Node.js (22.12 or newer recommended). You’ll also need one AI tool you can already chat with in your terminal. FRIDAY supports Claude Code, Codex, AGY, Gemini CLI, OpenCode, and Pi.

```bash
git clone https://github.com/TeenLucifer/friday.git
cd friday
npm install
npm run dev
```

Open the address printed in your terminal, usually [localhost:5173](http://localhost:5173).

1. Go to **工作台 → 人员** (Team) and click **新建人员**. Give your teammate a name and choose an engine.
2. Under **项目** (Projects), click **新建项目**. Add your teammate and choose a project lead.
3. Open **项目群** (Project chat) and try “I want to make a map of weekend walks. What are the first three things we should build?”

<details>
<summary>Deployment, desktop app, and tool connections</summary>

Run `npm start` from the repository root to build and start the server. The default address is [127.0.0.1:3001](http://127.0.0.1:3001).

For the macOS or Windows tray app, set up Rust and the Tauri prerequisites. Then open a second terminal at the repository root and run the following commands.

```bash
cd desktop
npm install
npm run dev
```

| Built-in MCP server | Purpose | Path |
| --- | --- | --- |
| `friday-agents` | Teammates and project membership | `/mcp/agents` |
| `friday-tasks` | Projects, tasks, and deliverables | `/mcp/tasks` |
| `friday-group` | Channels, direct messages, and mentions | `/mcp/group` |

</details>

---

<p align="center">
  Built by <a href="https://github.com/TeenLucifer">@TeenLucifer</a> and FRIDAY<br />
  <sub><a href="./LICENSE">AGPL-3.0-or-later</a> · <a href="./NOTICE">NOTICE</a></sub>
</p>
