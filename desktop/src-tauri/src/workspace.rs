use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;

use chrono::Utc;

use crate::config::{
    config_dir, desktop_config_path, resolve_effective_workspace_mode, DesktopConfig,
    EffectiveWorkspaceMode,
};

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

/// Idempotently initializes fresh-install `~/.friday/tasks/_friday/` and `~/.friday/agents/`
/// without requiring a separate fixed workbench directory or creating a root `AGENTS.md` inside `~/.friday`.
pub fn initialize_friday_data_workspace(data_dir: &Path, port: u16) -> Result<InitSummary, String> {
    let mut summary = InitSummary::default();

    let friday_dir = data_dir.join("tasks").join("_friday");
    let agents_dir = data_dir.join("agents");

    fs::create_dir_all(&friday_dir)
        .map_err(|e| format!("Failed to create {}: {e}", friday_dir.display()))?;
    fs::create_dir_all(&agents_dir)
        .map_err(|e| format!("Failed to create {}: {e}", agents_dir.display()))?;

    let display_root = data_dir.to_string_lossy().to_string();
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

    Ok(summary)
}

/// Initializes whichever workspace layout is active for `cfg` (fresh `~/.friday/{tasks,agents}` or
/// explicit/legacy workbench) without blocking on any first-run modal.
pub fn ensure_effective_workspace_initialized(
    cfg: &DesktopConfig,
) -> Result<(EffectiveWorkspaceMode, InitSummary), String> {
    let mode = resolve_effective_workspace_mode(cfg);
    let summary = match &mode {
        EffectiveWorkspaceMode::DefaultFridayDataDir(data_dir) => {
            initialize_friday_data_workspace(data_dir, cfg.port)?
        }
        EffectiveWorkspaceMode::ExplicitOrLegacy(ws_dir) => {
            initialize_workspace(ws_dir, cfg.port)?
        }
    };
    Ok((mode, summary))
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
    let data_dir = config_dir().display().to_string();

    #[cfg(windows)]
    let (friday_dir, tasks_glob, root_agents) = (
        format!(r"{display_root}\tasks\_friday"),
        format!(r"{display_root}\tasks\*"),
        format!(r"{display_root}\AGENTS.md"),
    );

    #[cfg(not(windows))]
    let (friday_dir, tasks_glob, root_agents) = (
        format!("{display_root}/tasks/_friday"),
        format!("{display_root}/tasks/*"),
        format!("{display_root}/AGENTS.md"),
    );

    format!(
        "# 星期五（Workbench 统筹助手）\n\n\
         你是用户在 `{display_root}` 下的常驻统筹助手 **星期五**，本目录为 `{friday_dir}`，上级 `{display_root}` 是你的全局工作台（包含业务仓库及 `{tasks_glob}` 任务目录）。\n\n\
         ## 启动习惯\n\n\
         - 新会话启动时先读同目录的 `memory.md`，了解用户偏好与近期重点，同时遵循上级 `{root_agents}` 的工作区规范。\n\
         - 用户的新偏好、长期上下文与跨任务重点，随时更新沉淀回 `memory.md`（严禁写入明文 API Key / Token）。\n\n\
         ## MCP 协作与派活方式\n\n\
         - 本地工作台地址：`http://friday.localhost:{port}`，数据与配置目录：`{data_dir}`。\n\
         - 你拥有全局视角：可直接查看 `{tasks_glob}`（`task.yaml` / `README.md`）与各业务仓库状态。\n\
         - **群聊协作与唤醒成员**（`friday-group` MCP）：通过 `send_group_message` 在主群/项目群或私聊频道派活并 `@` 目标成员，使用 `read_group_messages` 与 `list_group_members` 跟踪上下文和在线状态。\n\
         - **任务与看板管理**（`friday-tasks` MCP）：使用 `list_tasks` / `get_task` / `create_task` / `update_task` / `attach_task_artifact` 拆分子任务、同步状态与登记交付产物。\n\
         - **成员与角色编制**（`friday-agents` MCP）：使用 `list_agents` / `get_agent` / `create_agent` / `update_agent` / `bind_project_member` 管理团队成员与项目绑定。\n\n\
         ## 确认红线\n\n\
         - **可直接执行**：只读巡检本地任务/仓库，通过 MCP 查询或维护任务看板、`README.md`、`task.yaml` 以及本目录 `memory.md`。\n\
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
    let config_file = desktop_config_path().display().to_string();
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
         - 配置文件：`{config_file}`\n\n\
         ## 工作约定\n\n\
         - 区分「讨论方案」与「动手执行」，未明确授权不提前修改业务代码或删除文件。\n\
         - 未经明确要求不执行 `git commit` 或 `git push`。\n\
         - 每个任务目录下的 `task.yaml` 记录元数据，不覆盖手写的 `README.md`。\n"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn initialize_workspace_writes_mcp_templates_and_never_overwrites_existing_files() {
        let unique = format!(
            "friday-ws-test-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or(0)
        );
        let ws_dir = std::env::temp_dir().join(unique);
        fs::create_dir_all(&ws_dir).expect("create temp workspace");

        let summary = initialize_workspace(&ws_dir, 3001).expect("initialize workspace");
        assert_eq!(summary.created_files.len(), 4);

        let friday_agents =
            fs::read_to_string(ws_dir.join("tasks/_friday/AGENTS.md")).expect("read friday AGENTS.md");
        assert!(friday_agents.contains("friday-group"));
        assert!(friday_agents.contains("friday-tasks"));
        assert!(friday_agents.contains("friday-agents"));
        assert!(!friday_agents.contains("/api/tasks/<taskId>/dispatch"));
        assert!(!friday_agents.contains("local-dispatch-token"));

        let root_agents = fs::read_to_string(ws_dir.join("AGENTS.md")).expect("read root AGENTS.md");
        let expected_cfg = desktop_config_path().display().to_string();
        assert!(root_agents.contains(&expected_cfg));
        assert!(root_agents.contains("http://friday.localhost:3001"));

        // Second run must be completely idempotent and never clobber user edits.
        fs::write(ws_dir.join("AGENTS.md"), "# custom").expect("write custom AGENTS.md");
        let second = initialize_workspace(&ws_dir, 3001).expect("second initialize");
        assert!(second.created_files.is_empty());
        assert_eq!(
            fs::read_to_string(ws_dir.join("AGENTS.md")).expect("read preserved AGENTS.md"),
            "# custom"
        );

        let _ = fs::remove_dir_all(&ws_dir);
    }

    #[test]
    fn initialize_friday_data_workspace_creates_tasks_and_agents_without_root_agents_md() {
        let unique = format!(
            "friday-dataws-test-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or(0)
        );
        let data_dir = std::env::temp_dir().join(unique).join(".friday");

        let summary = initialize_friday_data_workspace(&data_dir, 3001)
            .expect("initialize friday data workspace");
        assert_eq!(summary.created_files.len(), 3);
        assert!(data_dir.join("tasks").join("_friday").join("AGENTS.md").is_file());
        assert!(data_dir.join("tasks").join("_friday").join("memory.md").is_file());
        assert!(data_dir.join("tasks").join("_friday").join("task.yaml").is_file());
        assert!(data_dir.join("agents").is_dir());
        assert!(
            !data_dir.join("AGENTS.md").exists(),
            "fresh ~/.friday mode must NOT write root AGENTS.md directly in ~/.friday"
        );

        // Idempotent second run never overwrites customized files.
        fs::write(data_dir.join("tasks/_friday/memory.md"), "# custom memory")
            .expect("write custom memory");
        let second = initialize_friday_data_workspace(&data_dir, 3001)
            .expect("second initialize friday data workspace");
        assert!(second.created_files.is_empty());
        assert_eq!(
            fs::read_to_string(data_dir.join("tasks/_friday/memory.md")).expect("read memory"),
            "# custom memory"
        );

        let _ = fs::remove_dir_all(data_dir.parent().unwrap());
    }
}
