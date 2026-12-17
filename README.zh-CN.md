<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/lakeside-night.png" />
  <img src="./docs/lakeside-day.png" width="100%" alt="FRIDAY · 六位像素伙伴在湖畔集合" />
</picture>

<h1 align="center">和你的 AI 小队一起做项目</h1>

<p align="center">
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

**FRIDAY** 是一个运行在你电脑上的 AI 协作工作台。给每位伙伴取个名字、选好引擎，就能把他们拉进项目群。群里聊想法，看板上看进度，点开任务就能找交付的文件。

## 周五晚上，天气预报变了

假设你在做一款推荐散步路线的小应用，叫「周末去哪儿」。出门前一天，项目群里有了这样一段对话。

> **你**　明天有雨，能推荐几个室内去处吗？我收藏的河边路线可别丢了。
>
> **小满 · 项目负责人**　@阿焰 下雨时换一批推荐，收藏夹保持原样。@泡泡 如果用户没开定位呢？
>
> **泡泡**　可以手动选城市了。我把这项移到「待验收」，你在手机上试试？

打开「进度」，七件事已经做完三件。阿焰还在改雨天推荐，泡泡的城市选择已经可以试了。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/weekend-dark.png" />
  <img src="./docs/weekend-light.png" width="100%" alt="「周末去哪儿」演示项目的进度页。小满负责项目，六位伙伴分工完成七项任务。" />
</picture>

## 下次回来，接着上次的进度

- **找对人。** 每位伙伴都有自己的会话。在群里输入 `@` 选中阿焰，就能接着问他雨天推荐改得怎么样了。想看看现场，点他在群消息里的头像就能打开终端。
- **留下决定。** 把「天气只影响推荐，不能动收藏」写进项目的共享笔记。后来加入的伙伴也能在项目文档里读到这条约定。
- **换个引擎。** 切换时，FRIDAY 会把上一段工作交接给新引擎。切回来时，可以按时间和话题挑一段历史会话继续，也可以另开一段。
- **换台电脑。** 把 Mac、Windows 和 Linux 电脑配对，就能在同一个工作台上找人、看文件、跟进项目。平时用飞书，也可以把群聊接进来。

湖边那只小火龙也在成长。伙伴工作时会积累经验，升到一定等级就能进化。想让它一直当小火龙？进化时按一下 <kbd>B</kbd>。

## 组建第一支小队

先装好 Git 和 Node.js（推荐 22.12 或更新版本），再选一个你用得顺手的 AI 命令行工具，确认它能在终端里正常对话。FRIDAY 支持 Claude Code、Codex、AGY、Gemini CLI、OpenCode 和 Pi。

```bash
git clone https://github.com/TeenLucifer/friday.git
cd friday
npm install
npm run dev
```

打开终端里显示的网页地址，通常是 [localhost:5173](http://localhost:5173)。

1. 在 **工作台 → 人员** 里点「新建人员」，给第一位伙伴取个名字，选好引擎。
2. 在 **项目** 里点「新建项目」，加入伙伴，指定一位负责人。
3. 进入 **项目群**，试着发一句「我想做个周末散步地图，先帮我列出最值得做的三件事。」

<details>
<summary>部署、桌面端和工具接口</summary>

在仓库根目录运行 `npm start` 即可构建并启动服务，默认地址为 [127.0.0.1:3001](http://127.0.0.1:3001)。

macOS 和 Windows 也可以使用桌面托盘。准备好 Rust 和 Tauri 开发环境后，在另一个终端从仓库根目录运行以下命令。

```bash
cd desktop
npm install
npm run dev
```

| 内置 MCP 服务 | 用途 | 路径 |
| --- | --- | --- |
| `friday-agents` | 人员与项目成员管理 | `/mcp/agents` |
| `friday-tasks` | 项目、任务与交付文件 | `/mcp/tasks` |
| `friday-group` | 群聊、单聊与点名唤醒 | `/mcp/group` |

</details>

---

<p align="center">
  由 <a href="https://github.com/TeenLucifer">@TeenLucifer</a> 与 FRIDAY 一起打造<br />
  <sub><a href="./LICENSE">AGPL-3.0-or-later</a> · <a href="./NOTICE">NOTICE</a></sub>
</p>
