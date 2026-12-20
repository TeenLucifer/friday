use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
#[cfg(unix)]
use std::sync::atomic::{AtomicI32, Ordering};
use std::time::{Duration, Instant};

use chrono::Local;
use serde::Deserialize;

use crate::config::{
    append_app_log, check_unmigrated_legacy_data_dir, config_dir, database_path,
    dispatch_token_path, logs_dir, resolve_effective_workspace_mode, server_log_path,
    DesktopConfig, EffectiveWorkspaceMode,
};
use crate::workspace::{initialize_friday_data_workspace, initialize_workspace};

const MAX_LOG_BYTES: u64 = 10 * 1024 * 1024;

#[cfg(unix)]
static ACTIVE_CHILD_PGID: AtomicI32 = AtomicI32::new(0);

#[cfg(unix)]
extern "C" fn handle_termination_signal(sig: libc::c_int) {
    let pgid = ACTIVE_CHILD_PGID.swap(0, Ordering::SeqCst);
    if pgid > 0 {
        unsafe {
            libc::kill(-pgid, libc::SIGTERM);
        }
    }
    unsafe {
        libc::_exit(128 + sig);
    }
}

/// Installs async-signal-safe SIGTERM/SIGINT handlers on Unix so terminating the desktop binary
/// never leaves an orphaned Node child process behind.
#[cfg(unix)]
pub fn install_signal_handlers() {
    unsafe {
        libc::signal(
            libc::SIGTERM,
            handle_termination_signal as *const () as libc::sighandler_t,
        );
        libc::signal(
            libc::SIGINT,
            handle_termination_signal as *const () as libc::sighandler_t,
        );
    }
}

#[cfg(not(unix))]
pub fn install_signal_handlers() {}

/// Windows Job Object configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` so the OS kernel
/// automatically terminates the managed Node server (and its child tree) even if FRIDAY exits abruptly.
#[cfg(windows)]
mod win_job {
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;

    type Handle = *mut c_void;
    type Bool = i32;

    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: u32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;

    #[repr(C)]
    struct JobObjectBasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    struct JobObjectExtendedLimitInformation {
        basic_limit_information: JobObjectBasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(lp_job_attributes: *mut c_void, lp_name: *const u16) -> Handle;
        fn SetInformationJobObject(
            h_job: Handle,
            job_object_information_class: u32,
            lp_job_object_information: *const c_void,
            cb_job_object_information_length: u32,
        ) -> Bool;
        fn AssignProcessToJobObject(h_job: Handle, h_process: Handle) -> Bool;
        fn CloseHandle(h_object: Handle) -> Bool;
        fn GetLastError() -> u32;
    }

    pub struct ChildJobObject(Handle);

    // SAFETY: Windows Job Object handles are kernel handles safe to transfer across threads.
    unsafe impl Send for ChildJobObject {}

    impl ChildJobObject {
        pub fn attach(child: &Child) -> Result<Self, String> {
            unsafe {
                let job = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
                if job.is_null() {
                    return Err(format!("CreateJobObjectW failed (err={})", GetLastError()));
                }

                let mut info: JobObjectExtendedLimitInformation = std::mem::zeroed();
                info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

                let ok = SetInformationJobObject(
                    job,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    (&info as *const JobObjectExtendedLimitInformation).cast::<c_void>(),
                    size_of::<JobObjectExtendedLimitInformation>() as u32,
                );
                if ok == 0 {
                    let err = GetLastError();
                    CloseHandle(job);
                    return Err(format!("SetInformationJobObject failed (err={err})"));
                }

                let assigned = AssignProcessToJobObject(job, child.as_raw_handle());
                if assigned == 0 {
                    let err = GetLastError();
                    CloseHandle(job);
                    return Err(format!("AssignProcessToJobObject failed (err={err})"));
                }

                Ok(Self(job))
            }
        }
    }

    impl Drop for ChildJobObject {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    CloseHandle(self.0);
                }
                self.0 = std::ptr::null_mut();
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn creates_and_configures_kill_on_close_job_object() {
            #[cfg(target_pointer_width = "64")]
            assert_eq!(size_of::<JobObjectExtendedLimitInformation>(), 144);
            unsafe {
                let job = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
                assert!(!job.is_null());
                let mut info: JobObjectExtendedLimitInformation = std::mem::zeroed();
                info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    job,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    (&info as *const JobObjectExtendedLimitInformation).cast::<c_void>(),
                    size_of::<JobObjectExtendedLimitInformation>() as u32,
                );
                assert_ne!(ok, 0, "SetInformationJobObject failed: {}", GetLastError());
                CloseHandle(job);
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ServiceRunState {
    Stopped,
    Starting,
    RunningManaged,
    RunningExternal,
}

#[derive(Debug, Clone)]
pub struct ServiceSnapshot {
    pub state: ServiceRunState,
    pub port: u16,
    pub active_sessions: usize,
    pub last_error: Option<String>,
}

impl ServiceSnapshot {
    pub fn is_running(&self) -> bool {
        matches!(
            self.state,
            ServiceRunState::RunningManaged | ServiceRunState::RunningExternal
        )
    }
}

pub struct ServerManager {
    child: Option<Child>,
    #[cfg(windows)]
    child_job: Option<win_job::ChildJobObject>,
    managed_pid: Option<u32>,
    resource_dir: PathBuf,
    last_error: Option<String>,
    starting: bool,
}

impl ServerManager {
    pub fn new(resource_dir: PathBuf) -> Self {
        Self {
            child: None,
            #[cfg(windows)]
            child_job: None,
            managed_pid: None,
            resource_dir,
            last_error: None,
            starting: false,
        }
    }

    pub fn has_managed_child(&mut self) -> bool {
        self.reap_exited_child();
        self.child.is_some()
    }

    fn reap_exited_child(&mut self) {
        if let Some(child) = self.child.as_mut() {
            match child.try_wait() {
                Ok(Some(status)) => {
                    append_app_log(&format!(
                        "Managed server process exited (pid={:?}, status={status})",
                        self.managed_pid
                    ));
                    if !status.success() {
                        self.last_error = Some(format!("后台服务异常退出 ({status})"));
                    }
                    self.child = None;
                    #[cfg(windows)]
                    {
                        self.child_job = None;
                    }
                    self.managed_pid = None;
                    self.starting = false;
                    #[cfg(unix)]
                    ACTIVE_CHILD_PGID.store(0, Ordering::SeqCst);
                }
                Ok(None) => {}
                Err(err) => {
                    append_app_log(&format!("Error polling child status: {err}"));
                }
            }
        }
    }

    /// Resolves `(node_binary, app_root, entry_script)` for either developer mode or bundled zero-dep runtime.
    pub fn resolve_runtime(&self, cfg: &DesktopConfig) -> Result<(PathBuf, PathBuf, PathBuf), String> {
        let bundled_runtime = self.resource_dir.join("runtime");
        #[cfg(windows)]
        let bundled_node = bundled_runtime.join("bin").join("node.exe");
        #[cfg(not(windows))]
        let bundled_node = bundled_runtime.join("bin").join("node");

        if cfg.dev_mode {
            let source_dir = cfg
                .dev_source_dir
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .ok_or_else(|| "开发者模式已开启，但未配置本地 FRIDAY 源码目录".to_string())?;

            let entry = source_dir.join("dist-server").join("server").join("index.js");
            if !entry.is_file() {
                return Err(format!(
                    "开发者模式源码目录缺少构建产物：{}（请先执行 npm run build）",
                    entry.display()
                ));
            }

            let node_bin = find_system_node().unwrap_or_else(|| bundled_node.clone());
            if !node_bin.is_file() {
                return Err(format!(
                    "未找到可用的 Node 运行时（系统 PATH 与内置目录 {} 均不存在）",
                    bundled_node.display()
                ));
            }
            return Ok((node_bin, source_dir, entry));
        }

        let app_root = bundled_runtime.join("app");
        let entry = app_root.join("dist-server").join("server").join("index.js");
        if !bundled_node.is_file() {
            return Err(format!(
                "安装包内置 Node 运行时缺失：{}",
                bundled_node.display()
            ));
        }
        if !entry.is_file() {
            return Err(format!(
                "安装包内置服务产物缺失：{}",
                entry.display()
            ));
        }
        Ok((bundled_node, app_root, entry))
    }

    /// Starts the managed backend server unless already running (managed or external on the same port).
    pub fn start(&mut self, cfg: &DesktopConfig) -> Result<ServiceRunState, String> {
        self.reap_exited_child();
        if self.child.is_some() {
            return Ok(ServiceRunState::RunningManaged);
        }

        // Check if an external CloudCLI instance is already serving this port.
        if check_health(cfg.port, Duration::from_millis(800)) {
            append_app_log(&format!(
                "Detected existing healthy service on port {}; attaching as external",
                cfg.port
            ));
            self.last_error = None;
            return Ok(ServiceRunState::RunningExternal);
        }

        if let Err(msg) = check_unmigrated_legacy_data_dir() {
            self.last_error = Some(msg.clone());
            return Err(msg);
        }

        let workspace_mode = resolve_effective_workspace_mode(cfg);
        match &workspace_mode {
            EffectiveWorkspaceMode::DefaultFridayDataDir(data_dir) => {
                if let Err(msg) = initialize_friday_data_workspace(data_dir, cfg.port) {
                    self.last_error = Some(msg.clone());
                    return Err(msg);
                }
            }
            EffectiveWorkspaceMode::ExplicitOrLegacy(ws_dir) => {
                if let Err(msg) = initialize_workspace(ws_dir, cfg.port) {
                    self.last_error = Some(msg.clone());
                    return Err(msg);
                }
            }
        }

        let (node_bin, app_root, entry_script) = self.resolve_runtime(cfg)?;

        let log_dir = logs_dir();
        fs::create_dir_all(&log_dir).map_err(|e| format!("无法创建日志目录: {e}"))?;
        let log_path = server_log_path();
        rotate_log_if_needed(&log_path);

        let mut log_file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_path)
            .map_err(|e| format!("无法打开服务日志文件: {e}"))?;
        let ts = Local::now().format("%Y-%m-%d %H:%M:%S");
        let _ = writeln!(
            log_file,
            "\n==================== [FRIDAY {ts}] Starting server (port={}, devMode={}) ====================",
            cfg.port, cfg.dev_mode
        );
        let workspace_log_label = match &workspace_mode {
            EffectiveWorkspaceMode::DefaultFridayDataDir(dir) => {
                format!("default-friday:{}", dir.display())
            }
            EffectiveWorkspaceMode::ExplicitOrLegacy(dir) => {
                format!("legacy-or-explicit:{}", dir.display())
            }
        };
        let _ = writeln!(
            log_file,
            "node={} entry={} workspace={}",
            node_bin.display(),
            entry_script.display(),
            workspace_log_label
        );
        let log_err = log_file
            .try_clone()
            .map_err(|e| format!("无法复制日志文件句柄: {e}"))?;

        let db_path = database_path();
        if let Some(parent) = db_path.parent() {
            let _ = fs::create_dir_all(parent);
        }

        let active_data_dir = config_dir();
        let mut cmd = Command::new(&node_bin);
        cmd.arg(&entry_script)
            .current_dir(&app_root)
            .env("SERVER_PORT", cfg.port.to_string())
            .env("HOST", &cfg.host)
            .env("DATABASE_PATH", db_path.to_string_lossy().to_string())
            .env("PATH", build_augmented_path(node_bin.parent()))
            .stdin(Stdio::null())
            .stdout(Stdio::from(log_file))
            .stderr(Stdio::from(log_err));
        apply_workspace_env(&mut cmd, &workspace_mode, &active_data_dir);

        if !cfg.dev_mode {
            cmd.env("NODE_ENV", "production");
        }

        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            // Put the child Node server into its own process group so stop/exit cleanly terminates the whole tree.
            cmd.process_group(0);
        }

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let child = cmd.spawn().map_err(|e| {
            let msg = format!("启动 Node 服务失败 ({}): {e}", node_bin.display());
            self.last_error = Some(msg.clone());
            append_app_log(&msg);
            msg
        })?;

        let pid = child.id();
        #[cfg(windows)]
        {
            match win_job::ChildJobObject::attach(&child) {
                Ok(job) => {
                    self.child_job = Some(job);
                }
                Err(err) => {
                    append_app_log(&format!(
                        "Warning: could not attach Windows Job Object to server pid={pid}: {err}"
                    ));
                }
            }
        }
        append_app_log(&format!(
            "Spawned managed server pid={pid} on {}:{} (dev_mode={})",
            cfg.host, cfg.port, cfg.dev_mode
        ));
        self.child = Some(child);
        self.managed_pid = Some(pid);
        self.starting = true;
        self.last_error = None;
        #[cfg(unix)]
        ACTIVE_CHILD_PGID.store(pid as i32, Ordering::SeqCst);

        Ok(ServiceRunState::Starting)
    }

    /// Waits up to `timeout` for the spawned server to pass `GET /health` or exit early.
    pub fn wait_until_ready(&mut self, port: u16, timeout: Duration) -> Result<(), String> {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            self.reap_exited_child();
            if self.child.is_none() {
                self.starting = false;
                return Err(self
                    .last_error
                    .clone()
                    .unwrap_or_else(|| "后台服务启动后提前退出，请查看日志".to_string()));
            }
            if check_health(port, Duration::from_millis(500)) {
                self.starting = false;
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        self.starting = false;
        Err(format!("等待端口 :{port} 健康检查超时，请查看日志"))
    }

    /// Cleanly terminates the managed child process (and its process group / tree), preventing orphan Node processes.
    pub fn stop(&mut self) {
        self.reap_exited_child();
        let Some(mut child) = self.child.take() else {
            self.managed_pid = None;
            self.starting = false;
            return;
        };
        let pid = child.id();
        self.managed_pid = None;
        self.starting = false;
        #[cfg(unix)]
        ACTIVE_CHILD_PGID.store(0, Ordering::SeqCst);
        append_app_log(&format!("Stopping managed server process tree (pid={pid})"));

        #[cfg(unix)]
        {
            let pgid = -(pid as libc::pid_t);
            unsafe {
                libc::kill(pgid, libc::SIGTERM);
            }
            let deadline = Instant::now() + Duration::from_secs(4);
            let mut exited = false;
            while Instant::now() < deadline {
                match child.try_wait() {
                    Ok(Some(_)) => {
                        exited = true;
                        break;
                    }
                    Ok(None) => std::thread::sleep(Duration::from_millis(100)),
                    Err(_) => break,
                }
            }
            if !exited {
                append_app_log(&format!(
                    "Managed server pid={pid} did not exit after SIGTERM; sending SIGKILL to process group"
                ));
                unsafe {
                    libc::kill(pgid, libc::SIGKILL);
                }
                let _ = child.wait();
            }
        }

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            let _ = Command::new("taskkill")
                .args(["/PID", &pid.to_string(), "/T", "/F"])
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
            let _ = child.kill();
            let _ = child.wait();
            // Drop job handle after taskkill/wait so the kernel cleans up any remaining descendants.
            self.child_job = None;
        }

        append_app_log(&format!("Managed server pid={pid} stopped cleanly"));
    }

    /// Produces a live snapshot of service health and active/busy sessions.
    pub fn probe_snapshot(&mut self, cfg: &DesktopConfig) -> ServiceSnapshot {
        self.reap_exited_child();
        let has_child = self.child.is_some();
        let healthy = check_health(cfg.port, Duration::from_millis(900));

        let state = if has_child {
            if healthy {
                self.starting = false;
                ServiceRunState::RunningManaged
            } else if self.starting {
                ServiceRunState::Starting
            } else {
                // Child is alive but momentarily not responding (e.g. heavy load or still booting).
                ServiceRunState::Starting
            }
        } else if healthy {
            ServiceRunState::RunningExternal
        } else {
            ServiceRunState::Stopped
        };

        let active_sessions = if healthy {
            probe_active_sessions(cfg)
        } else {
            0
        };

        ServiceSnapshot {
            state,
            port: cfg.port,
            active_sessions,
            last_error: self.last_error.clone(),
        }
    }
}

impl Drop for ServerManager {
    fn drop(&mut self) {
        self.stop();
    }
}

pub fn check_health(port: u16, timeout: Duration) -> bool {
    let url = format!("http://127.0.0.1:{port}/health");
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(timeout)
        .timeout_read(timeout)
        .timeout(timeout)
        .build();
    match agent.get(&url).call() {
        Ok(resp) => resp.status() == 200,
        Err(_) => false,
    }
}

#[derive(Debug, Deserialize)]
struct GroupMembersResponse {
    #[serde(default)]
    members: Vec<GroupMemberItem>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GroupMemberItem {
    #[serde(default)]
    member_id: Option<String>,
    #[serde(default)]
    task_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    pty_key: Option<String>,
    #[serde(default)]
    alive: bool,
    #[serde(default)]
    busy: bool,
    #[serde(default)]
    state: Option<String>,
}

fn summarize_active_members(members: &[GroupMemberItem]) -> usize {
    let mut active_keys: HashSet<String> = HashSet::new();

    for item in members {
        let is_running_state = item
            .state
            .as_deref()
            .map(|s| s.eq_ignore_ascii_case("running"))
            .unwrap_or(false);
        let is_active = item.alive || item.busy || is_running_state;
        if is_active {
            let key = item
                .pty_key
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    item.session_id
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                })
                .or_else(|| {
                    item.member_id
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                })
                .map(str::to_string)
                .unwrap_or_else(|| {
                    format!(
                        "{}-anon-{}",
                        item.task_id.as_deref().unwrap_or("member"),
                        active_keys.len()
                    )
                });
            active_keys.insert(key);
        }
    }

    active_keys.len()
}

fn probe_active_sessions_at(port: u16, token: &str) -> usize {
    if token.trim().is_empty() {
        return 0;
    }

    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_millis(400))
        .timeout_read(Duration::from_millis(800))
        .timeout(Duration::from_millis(1000))
        .build();

    let url = format!("http://127.0.0.1:{port}/api/group/members?scope=local");
    let Ok(resp) = agent.get(&url).set("X-Dispatch-Token", token).call() else {
        return 0;
    };
    if resp.status() != 200 {
        return 0;
    }
    let Ok(payload) = resp.into_json::<GroupMembersResponse>() else {
        return 0;
    };

    summarize_active_members(&payload.members)
}

/// Probes active managed PTY sessions using a single request to
/// `GET /api/group/members?scope=local` authenticated with `X-Dispatch-Token`.
/// Safely degrades to `0` on any error without affecting server health reporting.
pub fn probe_active_sessions(cfg: &DesktopConfig) -> usize {
    let token = match fs::read_to_string(dispatch_token_path()) {
        Ok(raw) => raw.trim().to_string(),
        Err(_) => return 0,
    };
    probe_active_sessions_at(cfg.port, &token)
}

fn apply_workspace_env(cmd: &mut Command, mode: &EffectiveWorkspaceMode, data_dir: &Path) {
    cmd.env("FRIDAY_DATA_DIR", data_dir);
    match mode {
        EffectiveWorkspaceMode::ExplicitOrLegacy(ws_dir) => {
            cmd.env("WORKSPACES_ROOT", ws_dir);
            cmd.env("WORKBENCH_ROOT", ws_dir);
        }
        EffectiveWorkspaceMode::DefaultFridayDataDir(_) => {
            cmd.env_remove("WORKSPACES_ROOT");
            cmd.env_remove("WORKBENCH_ROOT");
        }
    }
}

fn rotate_log_if_needed(path: &Path) {
    if let Ok(meta) = fs::metadata(path) {
        if meta.len() >= MAX_LOG_BYTES {
            let backup = path.with_extension("log.1");
            let _ = fs::remove_file(&backup);
            let _ = fs::rename(path, &backup);
        }
    }
}

fn find_system_node() -> Option<PathBuf> {
    #[cfg(windows)]
    let binary_name = "node.exe";
    #[cfg(not(windows))]
    let binary_name = "node";

    let path_str = build_augmented_path(None);
    for dir in std::env::split_paths(&path_str) {
        let candidate = dir.join(binary_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn build_augmented_path(node_dir: Option<&Path>) -> String {
    let mut paths: Vec<PathBuf> = Vec::new();
    if let Some(dir) = node_dir {
        paths.push(dir.to_path_buf());
    }

    #[cfg(target_os = "macos")]
    {
        for extra in ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin"] {
            paths.push(PathBuf::from(extra));
        }
        if let Some(home) = dirs::home_dir() {
            paths.push(home.join(".local").join("bin"));
            paths.push(home.join(".cargo").join("bin"));
        }
    }

    if let Ok(existing) = std::env::var("PATH") {
        for p in std::env::split_paths(&existing) {
            if !paths.contains(&p) {
                paths.push(p);
            }
        }
    }

    std::env::join_paths(paths)
        .map(|os| os.to_string_lossy().to_string())
        .unwrap_or_else(|_| std::env::var("PATH").unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write as IoWrite};
    use std::net::TcpListener;

    #[test]
    fn summarize_active_members_counts_alive_busy_and_running_states() {
        let members = vec![
            GroupMemberItem {
                member_id: Some("local:task-a:sess-1".to_string()),
                task_id: Some("task-a".to_string()),
                session_id: Some("sess-1".to_string()),
                pty_key: Some("pty-1".to_string()),
                alive: true,
                busy: false,
                state: Some("idle".to_string()),
            },
            // Duplicate pty_key should deduplicate active count while still propagating busy state.
            GroupMemberItem {
                member_id: Some("local:task-a:sess-1-dup".to_string()),
                task_id: Some("task-a".to_string()),
                session_id: Some("sess-1".to_string()),
                pty_key: Some("pty-1".to_string()),
                alive: true,
                busy: true,
                state: Some("idle".to_string()),
            },
            GroupMemberItem {
                member_id: Some("local:task-b:sess-2".to_string()),
                task_id: Some("task-b".to_string()),
                session_id: Some("sess-2".to_string()),
                pty_key: None,
                alive: false,
                busy: false,
                state: Some("Running".to_string()),
            },
            GroupMemberItem {
                member_id: Some("local:task-c:sess-3".to_string()),
                task_id: Some("task-c".to_string()),
                session_id: Some("sess-3".to_string()),
                pty_key: Some("pty-3".to_string()),
                alive: false,
                busy: false,
                state: Some("exited".to_string()),
            },
        ];

        assert_eq!(summarize_active_members(&members), 2);

        let idle_only = vec![GroupMemberItem {
            member_id: Some("local:task-a:sess-1".to_string()),
            task_id: Some("task-a".to_string()),
            session_id: Some("sess-1".to_string()),
            pty_key: Some("pty-1".to_string()),
            alive: true,
            busy: false,
            state: Some("idle".to_string()),
        }];
        assert_eq!(summarize_active_members(&idle_only), 1);
    }

    #[test]
    fn probe_active_sessions_at_queries_group_members_with_dispatch_token() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback test listener");
        let port = listener.local_addr().expect("local addr").port();

        let server_thread = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept request");
            let mut reader = BufReader::new(stream.try_clone().expect("clone stream"));
            let mut request_line = String::new();
            reader.read_line(&mut request_line).expect("read request line");

            let mut dispatch_header = None;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).expect("read header line");
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    break;
                }
                if let Some((k, v)) = trimmed.split_once(':') {
                    if k.eq_ignore_ascii_case("x-dispatch-token") {
                        dispatch_header = Some(v.trim().to_string());
                    }
                }
            }

            let body = r#"{"members":[{"memberId":"local:_friday:s1","taskId":"_friday","sessionId":"s1","ptyKey":"pty-s1","alive":true,"busy":true,"state":"running"},{"memberId":"local:t2:s2","taskId":"t2","sessionId":"s2","alive":true,"busy":false,"state":"idle"},{"memberId":"local:t3:s3","taskId":"t3","sessionId":"s3","alive":false,"busy":false,"state":"exited"}]}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(response.as_bytes()).expect("write response");
            (request_line, dispatch_header)
        });

        let result = probe_active_sessions_at(port, "test-dispatch-secret");
        let (request_line, dispatch_header) = server_thread.join().expect("join server thread");

        assert!(
            request_line.starts_with("GET /api/group/members?scope=local HTTP/"),
            "unexpected request line: {request_line}"
        );
        assert_eq!(dispatch_header.as_deref(), Some("test-dispatch-secret"));
        assert_eq!(result, 2);
    }

    #[test]
    fn probe_active_sessions_at_returns_zero_on_unauthorized_or_empty_token() {
        assert_eq!(probe_active_sessions_at(3001, "   "), 0);

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback test listener");
        let port = listener.local_addr().expect("local addr").port();

        let server_thread = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept request");
            let response = "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            let _ = stream.write_all(response.as_bytes());
        });

        assert_eq!(probe_active_sessions_at(port, "bad-token"), 0);
        let _ = server_thread.join();
    }

    #[test]
    fn apply_workspace_env_uses_default_friday_without_workbench_vars_and_sets_vars_for_legacy() {
        let data_dir = PathBuf::from("/tmp/friday-env-test/.friday");
        let legacy_dir = PathBuf::from("/tmp/friday-env-test/workbench");

        let mut fresh_cmd = Command::new("node");
        apply_workspace_env(
            &mut fresh_cmd,
            &EffectiveWorkspaceMode::DefaultFridayDataDir(data_dir.clone()),
            &data_dir,
        );
        let fresh_envs: Vec<(String, Option<String>)> = fresh_cmd
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().to_string(),
                    v.map(|val| val.to_string_lossy().to_string()),
                )
            })
            .collect();
        assert!(fresh_envs.contains(&(
            "FRIDAY_DATA_DIR".to_string(),
            Some(data_dir.to_string_lossy().to_string())
        )));
        assert!(fresh_envs.contains(&("WORKBENCH_ROOT".to_string(), None)));
        assert!(fresh_envs.contains(&("WORKSPACES_ROOT".to_string(), None)));

        let mut legacy_cmd = Command::new("node");
        apply_workspace_env(
            &mut legacy_cmd,
            &EffectiveWorkspaceMode::ExplicitOrLegacy(legacy_dir.clone()),
            &data_dir,
        );
        let legacy_envs: Vec<(String, Option<String>)> = legacy_cmd
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().to_string(),
                    v.map(|val| val.to_string_lossy().to_string()),
                )
            })
            .collect();
        assert!(legacy_envs.contains(&(
            "WORKBENCH_ROOT".to_string(),
            Some(legacy_dir.to_string_lossy().to_string())
        )));
        assert!(legacy_envs.contains(&(
            "WORKSPACES_ROOT".to_string(),
            Some(legacy_dir.to_string_lossy().to_string())
        )));
    }
}
