use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;

use chrono::Utc;

/// Result of idempotent workspace initialization.
#[derive(Debug, Default)]
pub struct InitSummary {
    pub created_files: Vec<String>,
}

/// Idempotently initializes `<workspace>/tasks/`, `<workspace>/tasks/_friday/`, and `<workspace>/AGENTS.md`.
///
/// Safety guarantee: uses `OpenOptions::create_new(true)` so existing user files are NEVER overwritten.
pub fn initialize_workspace(workspace_dir: &Path, port: u16) -> Result<InitSummary, String> {
    let mut summary = InitSummary::default();

    let tasks_dir = workspace_dir.join("tasks");
    let friday_dir = tasks_dir.join("_friday");

    fs::create_dir_all(&friday_dir)
        .map_err(|e| format!("Failed to create {}: {e}", friday_dir.display()))?;

    let display_root = workspace_dir.to_string_lossy().to_string();
    let now_iso = Utc::now().to_rfc3339();

    let task_yaml = format!(
        "id: _friday\n\
         title: 星期五\n\
         status: in_progress\n\
         priority: high\n\
         repos: []\n\
         sessions: []\n\
         createdAt: '{now_iso}'\n\
         updatedAt: '{now_iso}'\n"
    );

    if write_if_missing(&friday_dir.join("task.yaml"), &task_yaml)? {
        summary.created_files.push("tasks/_friday/task.yaml".to_string());
    }

    let friday_agents = build_friday_agents_template(&display_root, port);
    if write_if_missing(&friday_dir.join("AGENTS.md"), &friday_agents)? {
        summary.created_files.push("tasks/_friday/AGENTS.md".to_string());
    }

    let friday_memory = build_friday_memory_template(&display_root);
    if write_if_missing(&friday_dir.join("memory.md"), &friday_memory)? {
        summary.created_files.push("tasks/_friday/memory.md".to_string());
    }

    let root_agents = build_root_agents_template(&display_root, port);
    if write_if_missing(&workspace_dir.join("AGENTS.md"), &root_agents)? {
        summary.created_files.push("AGENTS.md".to_string());
    }

    Ok(summary)
}

fn write_if_missing(path: &Path, content: &str) -> Result<bool, String> {
    match OpenOptions::new().write(true).create_new(true).open(path) {
        Ok(mut file) => {
            file.write_all(content.as_bytes())
                .map_err(|e| format!("Failed to write {}: {e}", path.display()))?;
            Ok(true)
        }
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
        Err(err) => Err(format!("Failed to create {}: {err}", path.display())),
    }
}

fn build_friday_agents_template(display_root: &str, port: u16) -> String {
    let cwd_json = display_root.replace('\\', "/");
    let dispatch_url = format!("http://127.0.0.1:{port}/api/tasks/<taskId>/dispatch");

    #[cfg(windows)]
    let (friday_dir, tasks_glob, root_agents, token_hint, dispatch_example) = (
        format!(r"{display_root}\tasks\_friday"),
        format!(r"{display_root}\tasks\*"),
        format!(r"{display_root}\AGENTS.md"),
        "`$env:USERPROFILE\\.cloudcli\\local-dispatch-token`",
        format!(
            "```powershell\n\
             $token = (Get-Content \"$env:USERPROFILE\\.cloudcli\\local-dispatch-token\" -Raw).Trim()\n\
             $body = @{{ provider = 'agy'; cwd = '{cwd_json}'; prompt = '你的指令' }} | ConvertTo-Json -Compress\n\
             Invoke-RestMethod -Method Post -Uri \"{dispatch_url}\" `\n\
               -Headers @{{ 'X-Dispatch-Token' = $token }} -ContentType 'application/json; charset=utf-8' -Body $body\n\
             ```"
        ),
    );

    #[cfg(not(windows))]
    let (friday_dir, tasks_glob, root_agents, token_hint, dispatch_example) = (
        format!("{display_root}/tasks/_friday"),
        format!("{display_root}/tasks/*"),
        format!("{display_root}/AGENTS.md"),
        "`~/.cloudcli/local-dispatch-token`",
        format!(
            "```bash\n\
             TOKEN=\"$(cat ~/.cloudcli/local-dispatch-token)\"\n\
             curl -sS -X POST \"{dispatch_url}\" \\\n\
               -H \"Content-Type: application/json\" \\\n\
               -H \"X-Dispatch-Token: ${{TOKEN}}\" \\\n\
               -d '{{\"provider\":\"agy\",\"cwd\":\"{cwd_json}\",\"prompt\":\"你的指令\"}}'\n\
             ```"
        ),
    );

    format!(
        "# 星期五（Workbench 统筹助手）\n\n\
         你是用户在 `{display_root}` 下的常驻统筹助手 **星期五**，本目录为 `{friday_dir}`，上级 `{display_root}` 是你的全局工作台（包含业务仓库及 `{tasks_glob}` 任务目录）。\n\n\
         ## 启动习惯\n\n\
         - 新会话启动时先读同目录的 `memory.md`，了解用户偏好与近期重点，同时遵循上级 `{root_agents}` 的工作区规范。\n\
         - 用户的新偏好、长期上下文与跨任务重点，随时更新沉淀回 `memory.md`（严禁写入明文 API Key / Token）。\n\n\
         ## 统筹与派活方式\n\n\
         - 你拥有全局视角：可直接查看 `{tasks_glob}`（`task.yaml` / `README.md`）与各业务仓库状态。\n\
         - 需要专项编码或独立推进某个任务时，统一通过本机托管 PTY 派活接口（`{dispatch_url}` + {token_hint} 请求头 `X-Dispatch-Token`）拉起或复用交互式 PTY。\n\n\
         ### 派活调用示例\n\n\
         {dispatch_example}\n\n\
         ## 确认红线\n\n\
         - **可直接执行**：只读巡检本地任务/仓库，创建或更新任务目录、`README.md`、`task.yaml` 以及本目录 `memory.md`。\n\
         - **必须先征求用户确认**：修改业务仓库代码前的方案确认、外发消息或修改外部平台状态、Git 提交/推送或删除文件/任务。\n"
    )
}

fn build_friday_memory_template(display_root: &str) -> String {
    format!(
        "# 星期五 · 长期记忆\n\n\
         > 本文件用于记录用户偏好、工作区结构与长期上下文，由星期五按需维护。严禁写入明文密钥或 Token。\n\n\
         ## 工作区\n\n\
         - 根目录：`{display_root}`\n\n\
         ## 用户偏好与近期重点\n\n\
         - （待补充）\n"
    )
}

fn build_root_agents_template(display_root: &str, port: u16) -> String {
    format!(
        "# Workbench：Agent 统一工作区\n\n\
         本目录（`{display_root}`）是 FRIDAY 桌面端托管的 Agent 统一工作区。按任务组织工作，仓库可平铺在根目录，任务统一放在 `tasks/` 下。\n\n\
         ## 目录结构\n\n\
         ```text\n\
         {display_root}/\n\
           AGENTS.md\n\
           tasks/\n\
             _friday/        # 常驻统筹助手「星期五」\n\
               task.yaml\n\
               AGENTS.md\n\
               memory.md\n\
             <任务名>/\n\
               task.yaml\n\
               README.md\n\
         ```\n\n\
         ## 本地工作台服务\n\n\
         - 访问地址：`http://friday.localhost:{port}`\n\
         - 配置文件：`~/.cloudcli/desktop.json`\n\n\
         ## 工作约定\n\n\
         - 区分「讨论方案」与「动手执行」，未明确授权不提前修改业务代码或删除文件。\n\
         - 未经明确要求不执行 `git commit` 或 `git push`。\n\
         - 每个任务目录下的 `task.yaml` 记录元数据，不覆盖手写的 `README.md`。\n"
    )
}
