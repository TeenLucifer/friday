use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use chrono::Local;
use serde::{Deserialize, Serialize};

pub const DEFAULT_PORT: u16 = 3001;
pub const DEFAULT_HOST: &str = "127.0.0.1";
pub const DEFAULT_BROWSER_HOST: &str = "friday.localhost";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopConfig {
    #[serde(default)]
    pub workspace_dir: Option<String>,
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default = "default_host")]
    pub host: String,
    #[serde(default)]
    pub dev_mode: bool,
    #[serde(default)]
    pub dev_source_dir: Option<String>,
    #[serde(default)]
    pub auto_start: bool,
    #[serde(default)]
    pub mute_notifications: bool,
}

fn default_port() -> u16 {
    DEFAULT_PORT
}

fn default_host() -> String {
    DEFAULT_HOST.to_string()
}

impl Default for DesktopConfig {
    fn default() -> Self {
        Self {
            workspace_dir: None,
            port: DEFAULT_PORT,
            host: DEFAULT_HOST.to_string(),
            dev_mode: false,
            dev_source_dir: None,
            auto_start: false,
            mute_notifications: false,
        }
    }
}

/// Resolves the active data directory for a given home path.
/// Runtime strictly uses `<home>/.friday` with zero fallback to `<home>/.cloudcli`.
pub fn resolve_data_dir_for_home(home: &Path) -> PathBuf {
    home.join(".friday")
}

/// Infers the local developer-mode source directory under `<workspace>`:
/// strictly recognizes `<workspace>/friday` (containing `dist-server`) with zero fallback to legacy `claudecodeui`.
pub fn infer_dev_source_dir(workspace_dir: &Path) -> Option<PathBuf> {
    let candidate = workspace_dir.join("friday");
    if candidate.join("dist-server").is_dir() {
        return Some(candidate);
    }
    None
}

fn effective_home_dir() -> PathBuf {
    // Check HOME/USERPROFILE explicitly first so isolated test harnesses overriding HOME work reliably on macOS/Windows.
    #[cfg(unix)]
    if let Ok(home) = std::env::var("HOME") {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    #[cfg(windows)]
    if let Ok(profile) = std::env::var("USERPROFILE") {
        let trimmed = profile.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("."))
}

fn normalize_path_for_compare(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for comp in path.components() {
        match comp {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    #[cfg(windows)]
    {
        PathBuf::from(normalized.to_string_lossy().to_lowercase())
    }
    #[cfg(not(windows))]
    {
        normalized
    }
}

fn is_same_or_inside_dir(candidate: &Path, root: &Path) -> bool {
    let norm_candidate = normalize_path_for_compare(candidate);
    let norm_root = normalize_path_for_compare(root);
    norm_candidate == norm_root || norm_candidate.starts_with(&norm_root)
}

fn is_non_empty_file(path: &Path) -> bool {
    fs::metadata(path)
        .map(|meta| meta.is_file() && meta.len() > 0)
        .unwrap_or(false)
}

fn find_non_empty_file_in_dir(dir: &Path, max_depth: usize) -> Option<PathBuf> {
    let entries = fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if let Ok(meta) = entry.metadata() {
            if meta.is_file() && meta.len() > 0 {
                return Some(path);
            }
            if meta.is_dir() && max_depth > 0 {
                if let Some(found) = find_non_empty_file_in_dir(&path, max_depth - 1) {
                    return Some(found);
                }
            }
        }
    }
    None
}

/// Detects concrete legacy FRIDAY data inside `<home>/.cloudcli` (either non-empty `auth.db` /
/// `auth.db-wal`, OR explicit legacy config/token/assets artifacts from split-DB Windows hosts).
fn find_unmigrated_legacy_evidence(legacy_dir: &Path) -> Option<PathBuf> {
    const LEGACY_FILES: [&str; 7] = [
        "auth.db",
        "auth.db-wal",
        "nodes.json",
        "node-token",
        "local-dispatch-token",
        "desktop.json",
        "config.json",
    ];
    for name in LEGACY_FILES {
        let candidate = legacy_dir.join(name);
        if is_non_empty_file(&candidate) {
            return Some(candidate);
        }
    }
    const LEGACY_DIRS: [&str; 4] = ["assets", "sync-blobs", "mcp-actor-configs", "extensions"];
    for dir_name in LEGACY_DIRS {
        if let Some(found) = find_non_empty_file_in_dir(&legacy_dir.join(dir_name), 4) {
            return Some(found);
        }
    }
    None
}

/// Fail-fast guardrail evaluated against the ACTUAL resolved target data/database paths:
/// refuses to boot when the resolved target is `<home>/.friday` (even if explicitly set via
/// `FRIDAY_DATA_DIR` / `DATABASE_PATH`) and its target DB is missing or 0 bytes while
/// `<home>/.cloudcli` holds unmigrated legacy FRIDAY data (non-empty DB or split-DB artifacts).
pub fn check_unmigrated_legacy_data_dir_for_paths(
    home: &Path,
    target_data_dir: &Path,
    target_db_path: &Path,
) -> Result<(), String> {
    let default_friday_dir = home.join(".friday");
    let default_friday_db = default_friday_dir.join("auth.db");
    let legacy_dir = home.join(".cloudcli");

    let targets_default_home = is_same_or_inside_dir(target_data_dir, &default_friday_dir)
        || is_same_or_inside_dir(target_db_path, &default_friday_dir)
        || normalize_path_for_compare(target_db_path) == normalize_path_for_compare(&default_friday_db);
    if !targets_default_home {
        return Ok(());
    }

    if !is_non_empty_file(target_db_path) {
        if let Some(legacy_evidence) = find_unmigrated_legacy_evidence(&legacy_dir) {
            return Err(format!(
                "检测到未迁移的旧数据目录 {}，而目标库 {} 不存在或为空文件。拒绝自动新建空库，请先运行离线迁移脚本：node scripts/migrate-friday-data.mjs",
                legacy_evidence.display(),
                target_db_path.display()
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
pub fn check_unmigrated_legacy_data_dir_for_home(home: &Path) -> Result<(), String> {
    let friday_dir = resolve_data_dir_for_home(home);
    let friday_db = friday_dir.join("auth.db");
    check_unmigrated_legacy_data_dir_for_paths(home, &friday_dir, &friday_db)
}

pub fn check_unmigrated_legacy_data_dir() -> Result<(), String> {
    let home = effective_home_dir();
    let target_data_dir = config_dir();
    let target_db_path = database_path();
    check_unmigrated_legacy_data_dir_for_paths(&home, &target_data_dir, &target_db_path)
}

/// Resolves the active config/data directory strictly to `FRIDAY_DATA_DIR` or `<home>/.friday`
/// (zero fallback to `.cloudcli` or `CLOUDCLI_*` env vars).
pub fn config_dir() -> PathBuf {
    if let Ok(override_dir) = std::env::var("FRIDAY_DATA_DIR") {
        let trimmed = override_dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    resolve_data_dir_for_home(&effective_home_dir())
}

/// Returns true when `candidate` resolves to the active FRIDAY data directory (`config_dir()`).
pub fn is_friday_data_dir(candidate: &Path) -> bool {
    normalize_path_for_compare(candidate) == normalize_path_for_compare(&config_dir())
}

pub fn desktop_config_path() -> PathBuf {
    config_dir().join("desktop.json")
}

pub fn logs_dir() -> PathBuf {
    config_dir().join("logs")
}

pub fn server_log_path() -> PathBuf {
    logs_dir().join("desktop-server.log")
}

pub fn app_log_path() -> PathBuf {
    logs_dir().join("desktop-app.log")
}

fn resolve_database_path_with_override(
    data_dir: &Path,
    database_path_env: Option<&str>,
) -> PathBuf {
    if let Some(override_db) = database_path_env {
        let trimmed = override_db.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    data_dir.join("auth.db")
}

/// Resolves the active SQLite database path strictly matching `check_unmigrated_legacy_data_dir()`:
/// honors explicit `DATABASE_PATH` (if non-empty), otherwise `<config_dir()>/auth.db`.
pub fn database_path() -> PathBuf {
    let env_val = std::env::var("DATABASE_PATH").ok();
    resolve_database_path_with_override(&config_dir(), env_val.as_deref())
}

pub fn dispatch_token_path() -> PathBuf {
    config_dir().join("local-dispatch-token")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EffectiveWorkspaceMode {
    /// Explicit `workspaceDir` / `WORKBENCH_ROOT` / `WORKSPACES_ROOT` or detected legacy `~/workbench/{tasks,agents}`.
    ExplicitOrLegacy(PathBuf),
    /// Fresh install default using `~/.friday` (`FRIDAY_DATA_DIR`) for `tasks/` and `agents/`.
    DefaultFridayDataDir(PathBuf),
}

/// Returns true when `dir` contains legacy FRIDAY workbench markers (`tasks/` or `agents/`).
pub fn has_legacy_workbench_markers(dir: &Path) -> bool {
    dir.join("tasks").is_dir() || dir.join("agents").is_dir()
}

/// Detects an existing legacy workbench directory (`<home>/workbench` or `D:\workbench` on Windows)
/// only when it already holds `tasks/` or `agents/`.
pub fn detect_legacy_workspace_dir_for_home(home: &Path, is_windows: bool) -> Option<PathBuf> {
    let home_wb = home.join("workbench");
    if has_legacy_workbench_markers(&home_wb) {
        return Some(home_wb);
    }
    if is_windows {
        let win_d = PathBuf::from(r"D:\workbench");
        if normalize_path_for_compare(&win_d) != normalize_path_for_compare(&home_wb)
            && has_legacy_workbench_markers(&win_d)
        {
            return Some(win_d);
        }
    }
    None
}

/// Pure workspace mode resolver shared across desktop startup, workspace bootstrap, and server launch:
/// 1. Explicit `cfg.workspace_dir` (`desktop.json` / `FRIDAY_WORKSPACE_DIR`)
/// 2. Explicit `WORKBENCH_ROOT` / `WORKSPACES_ROOT` environment override
/// 3. Existing legacy `<home>/workbench/{tasks,agents}` (or `D:\workbench\{tasks,agents}` on Windows)
/// 4. Fresh-install default: `DefaultFridayDataDir(<data_dir>)` (`~/.friday`)
pub fn resolve_effective_workspace_mode_with_inputs(
    cfg: &DesktopConfig,
    env_workbench: Option<&str>,
    data_dir: &Path,
    home: &Path,
    is_windows: bool,
) -> EffectiveWorkspaceMode {
    let norm_data_dir = normalize_path_for_compare(data_dir);

    if let Some(ws) = cfg
        .workspace_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let ws_path = PathBuf::from(ws);
        if normalize_path_for_compare(&ws_path) == norm_data_dir {
            return EffectiveWorkspaceMode::DefaultFridayDataDir(data_dir.to_path_buf());
        }
        return EffectiveWorkspaceMode::ExplicitOrLegacy(ws_path);
    }

    if let Some(env_ws) = env_workbench.map(str::trim).filter(|s| !s.is_empty()) {
        let ws_path = PathBuf::from(env_ws);
        if normalize_path_for_compare(&ws_path) == norm_data_dir {
            return EffectiveWorkspaceMode::DefaultFridayDataDir(data_dir.to_path_buf());
        }
        return EffectiveWorkspaceMode::ExplicitOrLegacy(ws_path);
    }

    if let Some(legacy_dir) = detect_legacy_workspace_dir_for_home(home, is_windows) {
        return EffectiveWorkspaceMode::ExplicitOrLegacy(legacy_dir);
    }

    EffectiveWorkspaceMode::DefaultFridayDataDir(data_dir.to_path_buf())
}

pub fn resolve_effective_workspace_mode(cfg: &DesktopConfig) -> EffectiveWorkspaceMode {
    let env_ws = std::env::var("WORKBENCH_ROOT")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .or_else(|| {
            std::env::var("WORKSPACES_ROOT")
                .ok()
                .filter(|v| !v.trim().is_empty())
        });
    resolve_effective_workspace_mode_with_inputs(
        cfg,
        env_ws.as_deref(),
        &config_dir(),
        &effective_home_dir(),
        cfg!(target_os = "windows"),
    )
}

#[cfg(any(windows, test))]
fn resolve_windows_default_workspace_dir(home: &Path, existing_d_workbench: &Path) -> PathBuf {
    if existing_d_workbench.is_dir() {
        return existing_d_workbench.to_path_buf();
    }
    home.join("workbench")
}

pub fn suggested_default_workspace_dir() -> PathBuf {
    #[cfg(windows)]
    {
        let home = std::env::var("USERPROFILE")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(dirs::home_dir)
            .unwrap_or_else(|| PathBuf::from("."));
        return resolve_windows_default_workspace_dir(&home, Path::new(r"D:\workbench"));
    }
    #[cfg(unix)]
    if let Ok(home) = std::env::var("HOME") {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("workbench");
        }
    }
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("workbench")
}

/// Loads `<config_dir>/desktop.json` and applies optional `FRIDAY_PORT` / `FRIDAY_WORKSPACE_DIR` env overrides.
pub fn load_config() -> DesktopConfig {
    let mut cfg = read_json_file(&desktop_config_path()).unwrap_or_default();

    if cfg.port == 0 {
        cfg.port = DEFAULT_PORT;
    }
    if cfg.host.trim().is_empty() {
        cfg.host = DEFAULT_HOST.to_string();
    }

    if let Ok(port_env) = std::env::var("FRIDAY_PORT") {
        if let Ok(parsed) = port_env.trim().parse::<u16>() {
            if parsed > 0 {
                cfg.port = parsed;
            }
        }
    }
    if let Ok(ws_env) = std::env::var("FRIDAY_WORKSPACE_DIR") {
        let trimmed = ws_env.trim();
        if !trimmed.is_empty() {
            cfg.workspace_dir = Some(trimmed.to_string());
        }
    }

    // Auto-infer devSourceDir when empty: strictly `<workspace>/friday/dist-server` (zero legacy `claudecodeui` fallback).
    if cfg.dev_source_dir.as_deref().unwrap_or("").trim().is_empty() {
        if let Some(ws) = cfg.workspace_dir.as_deref() {
            if let Some(candidate) = infer_dev_source_dir(Path::new(ws)) {
                cfg.dev_source_dir = Some(candidate.to_string_lossy().to_string());
            }
        }
    }

    cfg
}

fn read_json_file(path: &Path) -> Option<DesktopConfig> {
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str::<DesktopConfig>(&raw).ok()
}

/// Persists config to `<config_dir>/desktop.json`.
pub fn save_config(cfg: &DesktopConfig) -> Result<(), String> {
    check_unmigrated_legacy_data_dir()?;
    let dir = config_dir();
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create config dir: {e}"))?;
    let json = serde_json::to_string_pretty(cfg)
        .map_err(|e| format!("Failed to serialize desktop config: {e}"))?;
    fs::write(desktop_config_path(), format!("{json}\n"))
        .map_err(|e| format!("Failed to write desktop.json: {e}"))?;
    Ok(())
}

pub fn workbench_url(cfg: &DesktopConfig) -> String {
    let trimmed = cfg.host.trim();
    let host = if trimmed.is_empty()
        || trimmed == "0.0.0.0"
        || trimmed == "127.0.0.1"
        || trimmed.eq_ignore_ascii_case("localhost")
    {
        DEFAULT_BROWSER_HOST
    } else {
        trimmed
    };
    format!("http://{host}:{}", cfg.port)
}

pub fn should_skip_browser_open() -> bool {
    matches!(
        std::env::var("FRIDAY_NO_BROWSER").ok().as_deref(),
        Some("1") | Some("true") | Some("TRUE")
    )
}

pub fn append_app_log(message: &str) {
    if check_unmigrated_legacy_data_dir().is_err() {
        eprintln!("[FRIDAY desktop] {message}");
        return;
    }
    let dir = logs_dir();
    if fs::create_dir_all(&dir).is_err() {
        return;
    }
    let path = app_log_path();
    let ts = Local::now().format("%Y-%m-%d %H:%M:%S");
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(file, "[{ts}] {message}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workbench_url_uses_friday_localhost_for_loopback_hosts() {
        for host in ["127.0.0.1", "localhost", "LOCALHOST", "0.0.0.0", "", "  "] {
            let cfg = DesktopConfig {
                host: host.to_string(),
                port: 3001,
                ..DesktopConfig::default()
            };
            assert_eq!(workbench_url(&cfg), "http://friday.localhost:3001");
        }
    }

    #[test]
    fn workbench_url_preserves_custom_host_and_port() {
        let cfg = DesktopConfig {
            host: "192.0.2.10".to_string(),
            port: 3019,
            ..DesktopConfig::default()
        };
        assert_eq!(workbench_url(&cfg), "http://192.0.2.10:3019");

        let cfg_domain = DesktopConfig {
            host: "  dev.friday.local  ".to_string(),
            port: 4000,
            ..DesktopConfig::default()
        };
        assert_eq!(workbench_url(&cfg_domain), "http://dev.friday.local:4000");
    }

    #[test]
    fn mute_notifications_defaults_false_and_roundtrips_json() {
        // Legacy desktop.json without muteNotifications field must deserialize cleanly to false.
        let legacy_json = r#"{
            "workspaceDir": "/tmp/workbench",
            "port": 3001,
            "host": "127.0.0.1",
            "devMode": false,
            "autoStart": true
        }"#;
        let parsed: DesktopConfig = serde_json::from_str(legacy_json).expect("parse legacy json");
        assert!(!parsed.mute_notifications);
        assert!(parsed.auto_start);

        let muted = DesktopConfig {
            mute_notifications: true,
            ..parsed
        };
        let serialized = serde_json::to_string_pretty(&muted).expect("serialize config");
        assert!(serialized.contains("\"muteNotifications\": true"));

        let roundtripped: DesktopConfig =
            serde_json::from_str(&serialized).expect("deserialize roundtrip");
        assert_eq!(roundtripped, muted);
        assert!(roundtripped.mute_notifications);
    }

    #[test]
    fn save_and_load_config_persists_mute_notifications_to_disk() {
        let unique = format!(
            "friday-cfg-test-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        );
        let temp_dir = std::env::temp_dir().join(unique);
        fs::create_dir_all(&temp_dir).expect("create temp config dir");

        let cfg = DesktopConfig {
            workspace_dir: Some("/tmp/ws".to_string()),
            port: 3021,
            mute_notifications: true,
            ..DesktopConfig::default()
        };
        let path = temp_dir.join("desktop.json");
        let json = serde_json::to_string_pretty(&cfg).expect("serialize");
        fs::write(&path, format!("{json}\n")).expect("write desktop.json");

        let loaded = read_json_file(&path).expect("read desktop.json");
        assert_eq!(loaded, cfg);
        assert!(loaded.mute_notifications);

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn resolve_data_dir_always_uses_friday_without_cloudcli_fallback() {
        let unique = format!(
            "friday-datadir-test-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        );
        let home = std::env::temp_dir().join(unique);
        fs::create_dir_all(&home).expect("create fake home");

        // Fresh host -> ~/.friday
        assert_eq!(resolve_data_dir_for_home(&home), home.join(".friday"));
        assert!(check_unmigrated_legacy_data_dir_for_home(&home).is_ok());

        // Legacy host with non-empty ~/.cloudcli/auth.db -> still resolves to ~/.friday AND triggers guard!
        let legacy_dir = home.join(".cloudcli");
        fs::create_dir_all(&legacy_dir).expect("create .cloudcli");
        fs::write(legacy_dir.join("auth.db"), b"legacy-db").expect("write legacy auth.db");
        assert_eq!(resolve_data_dir_for_home(&home), home.join(".friday"));
        assert!(check_unmigrated_legacy_data_dir_for_home(&home).is_err());

        // Case 1 (`blank`): 0-byte ~/.friday/auth.db MUST still be rejected!
        let friday_dir = home.join(".friday");
        fs::create_dir_all(&friday_dir).expect("create .friday");
        fs::write(friday_dir.join("auth.db"), b"").expect("write 0-byte friday auth.db");
        assert!(check_unmigrated_legacy_data_dir_for_home(&home).is_err());

        // Case 2 (`explicit`): explicit override pointing back at default ~/.friday MUST still be rejected!
        assert!(check_unmigrated_legacy_data_dir_for_paths(
            &home,
            &friday_dir,
            &friday_dir.join("auth.db"),
        )
        .is_err());

        // Case 3 (`separated`): genuinely isolated directory outside ~/.friday MUST be allowed!
        let separate_dir = home.join("../separate-isolated");
        assert!(check_unmigrated_legacy_data_dir_for_paths(
            &home,
            &separate_dir,
            &separate_dir.join("auth.db"),
        )
        .is_ok());

        // Once ~/.friday/auth.db is non-empty (migrated) while ~/.cloudcli stays as rollback backup -> guard passes.
        fs::write(friday_dir.join("auth.db"), b"migrated-db").expect("write friday auth.db");
        assert_eq!(resolve_data_dir_for_home(&home), friday_dir);
        assert!(check_unmigrated_legacy_data_dir_for_home(&home).is_ok());

        // Case 4 (Windows split-DB host): .cloudcli has 0-byte auth.db + nodes.json & assets,
        // while ~/.friday/auth.db is missing -> MUST be rejected!
        fs::write(legacy_dir.join("auth.db"), b"").expect("0-byte legacy auth.db");
        fs::write(legacy_dir.join("nodes.json"), b"{\"nodes\":[]}").expect("write legacy nodes.json");
        fs::create_dir_all(legacy_dir.join("assets")).expect("create legacy assets");
        fs::write(legacy_dir.join("assets").join("example.txt"), b"keep").expect("write legacy asset");
        fs::remove_file(friday_dir.join("auth.db")).expect("remove friday auth.db");
        assert!(check_unmigrated_legacy_data_dir_for_home(&home).is_err());

        // Case 5 (split-DB host with explicit non-empty external DATABASE_PATH) -> allowed AND database_path matches!
        let external_db = home.join("separate").join("actual.db");
        fs::create_dir_all(external_db.parent().unwrap()).expect("create separate dir");
        fs::write(&external_db, b"real-external-db").expect("write external db");
        let resolved_external =
            resolve_database_path_with_override(&friday_dir, external_db.to_str());
        assert_eq!(resolved_external, external_db);
        assert!(check_unmigrated_legacy_data_dir_for_paths(
            &home,
            &friday_dir,
            &resolved_external,
        )
        .is_ok());

        // Case 6 (isolated FRIDAY_DATA_DIR + explicit existing ~/.friday/auth.db) -> database_path matches guard!
        fs::write(friday_dir.join("auth.db"), b"migrated-db").expect("restore friday auth.db");
        let resolved_split_existing =
            resolve_database_path_with_override(&separate_dir, friday_dir.join("auth.db").to_str());
        assert_eq!(resolved_split_existing, friday_dir.join("auth.db"));
        assert!(check_unmigrated_legacy_data_dir_for_paths(
            &home,
            &separate_dir,
            &resolved_split_existing,
        )
        .is_ok());

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn infer_dev_source_dir_only_recognizes_friday_without_claudecodeui_fallback() {
        let unique = format!(
            "friday-devsrc-test-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        );
        let ws = std::env::temp_dir().join(unique);
        fs::create_dir_all(&ws).expect("create fake workspace");

        // Neither exists -> None
        assert_eq!(infer_dev_source_dir(&ws), None);

        // Only legacy claudecodeui/dist-server exists -> MUST NOT auto-select legacy repo
        fs::create_dir_all(ws.join("claudecodeui").join("dist-server")).expect("create legacy dist-server");
        assert_eq!(infer_dev_source_dir(&ws), None);

        // Unbuilt friday directory (without dist-server) alongside legacy claudecodeui -> still None
        fs::create_dir_all(ws.join("friday")).expect("create unbuilt friday dir");
        assert_eq!(infer_dev_source_dir(&ws), None);

        // Built friday/dist-server exists -> selects friday
        fs::create_dir_all(ws.join("friday").join("dist-server")).expect("create friday dist-server");
        assert_eq!(infer_dev_source_dir(&ws), Some(ws.join("friday")));

        let _ = fs::remove_dir_all(&ws);
    }

    #[test]
    fn resolve_windows_default_workspace_dir_only_reuses_existing_d_workbench() {
        let unique = format!(
            "friday-winws-test-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        );
        let root = std::env::temp_dir().join(unique);
        let fake_home = root.join("home");
        let fake_d_drive = root.join("D");
        let fake_d_workbench = fake_d_drive.join("workbench");
        fs::create_dir_all(&fake_home).expect("create fake home");
        fs::create_dir_all(&fake_d_drive).expect("create fake D drive");

        // Even when D:\ exists, default to home/workbench unless D:\workbench itself exists.
        assert_eq!(
            resolve_windows_default_workspace_dir(&fake_home, &fake_d_workbench),
            fake_home.join("workbench")
        );

        // Once D:\workbench exists as a directory, reuse it.
        fs::create_dir_all(&fake_d_workbench).expect("create fake D:\\workbench");
        assert_eq!(
            resolve_windows_default_workspace_dir(&fake_home, &fake_d_workbench),
            fake_d_workbench
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_effective_workspace_mode_defaults_to_friday_data_dir_and_preserves_legacy_installs() {
        let unique = format!(
            "friday-wsmode-test-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        );
        let root = std::env::temp_dir().join(unique);
        let fake_home = root.join("home");
        let fake_data_dir = fake_home.join(".friday");
        fs::create_dir_all(&fake_home).expect("create fake home");

        let default_cfg = DesktopConfig::default();

        // 1. Fresh install (no desktop.json workspaceDir, no env, no ~/workbench/{tasks,agents}) -> DefaultFridayDataDir
        assert_eq!(
            resolve_effective_workspace_mode_with_inputs(
                &default_cfg,
                None,
                &fake_data_dir,
                &fake_home,
                false,
            ),
            EffectiveWorkspaceMode::DefaultFridayDataDir(fake_data_dir.clone())
        );

        // 2. Empty ~/workbench without tasks/ or agents/ still counts as fresh install
        fs::create_dir_all(fake_home.join("workbench")).expect("create empty workbench");
        assert_eq!(
            resolve_effective_workspace_mode_with_inputs(
                &default_cfg,
                None,
                &fake_data_dir,
                &fake_home,
                false,
            ),
            EffectiveWorkspaceMode::DefaultFridayDataDir(fake_data_dir.clone())
        );

        // 3. Legacy ~/workbench/tasks detected -> ExplicitOrLegacy(~/workbench)
        fs::create_dir_all(fake_home.join("workbench").join("tasks")).expect("create legacy tasks");
        assert_eq!(
            resolve_effective_workspace_mode_with_inputs(
                &default_cfg,
                None,
                &fake_data_dir,
                &fake_home,
                false,
            ),
            EffectiveWorkspaceMode::ExplicitOrLegacy(fake_home.join("workbench"))
        );

        // 4. Explicit env WORKBENCH_ROOT overrides legacy dir
        let env_ws = root.join("custom-env-ws");
        assert_eq!(
            resolve_effective_workspace_mode_with_inputs(
                &default_cfg,
                Some(env_ws.to_str().unwrap()),
                &fake_data_dir,
                &fake_home,
                false,
            ),
            EffectiveWorkspaceMode::ExplicitOrLegacy(env_ws)
        );

        // 5. Explicit desktop.json workspaceDir takes top precedence
        let explicit_ws = root.join("explicit-ws");
        let explicit_cfg = DesktopConfig {
            workspace_dir: Some(explicit_ws.to_string_lossy().to_string()),
            ..DesktopConfig::default()
        };
        assert_eq!(
            resolve_effective_workspace_mode_with_inputs(
                &explicit_cfg,
                None,
                &fake_data_dir,
                &fake_home,
                false,
            ),
            EffectiveWorkspaceMode::ExplicitOrLegacy(explicit_ws)
        );

        // 6. Explicit workspaceDir pointing at ~/.friday itself stays in DefaultFridayDataDir mode
        let friday_cfg = DesktopConfig {
            workspace_dir: Some(fake_data_dir.to_string_lossy().to_string()),
            ..DesktopConfig::default()
        };
        assert_eq!(
            resolve_effective_workspace_mode_with_inputs(
                &friday_cfg,
                None,
                &fake_data_dir,
                &fake_home,
                false,
            ),
            EffectiveWorkspaceMode::DefaultFridayDataDir(fake_data_dir.clone())
        );

        let _ = fs::remove_dir_all(&root);
    }
}
