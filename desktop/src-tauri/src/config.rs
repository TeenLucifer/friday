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

/// Resolves the active data directory for a given home path:
/// prefers `<home>/.friday`, falling back seamlessly to `<home>/.cloudcli`
/// when `.friday` does not exist yet and `.cloudcli` already exists on disk.
pub fn resolve_data_dir_for_home(home: &Path) -> PathBuf {
    let friday_dir = home.join(".friday");
    if friday_dir.exists() {
        return friday_dir;
    }
    let legacy_dir = home.join(".cloudcli");
    if legacy_dir.exists() {
        return legacy_dir;
    }
    friday_dir
}

/// Infers the local developer-mode source directory under `<workspace>`:
/// prefers `<workspace>/friday` (containing `dist-server`), falling back to `<workspace>/claudecodeui`.
pub fn infer_dev_source_dir(workspace_dir: &Path) -> Option<PathBuf> {
    for repo_name in ["friday", "claudecodeui"] {
        let candidate = workspace_dir.join(repo_name);
        if candidate.join("dist-server").is_dir() {
            return Some(candidate);
        }
    }
    None
}

/// Resolves the active config/data directory (`~/.friday` with seamless `~/.cloudcli` fallback),
/// honoring `FRIDAY_DATA_DIR`, `FRIDAY_CONFIG_DIR`, `CLOUDCLI_DATA_DIR`, or `CLOUDCLI_CONFIG_DIR`.
pub fn config_dir() -> PathBuf {
    for key in [
        "FRIDAY_DATA_DIR",
        "FRIDAY_CONFIG_DIR",
        "CLOUDCLI_DATA_DIR",
        "CLOUDCLI_CONFIG_DIR",
    ] {
        if let Ok(override_dir) = std::env::var(key) {
            let trimmed = override_dir.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed);
            }
        }
    }
    // Check HOME/USERPROFILE explicitly first so isolated test harnesses overriding HOME work reliably on macOS.
    #[cfg(unix)]
    if let Ok(home) = std::env::var("HOME") {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            return resolve_data_dir_for_home(Path::new(trimmed));
        }
    }
    #[cfg(windows)]
    if let Ok(profile) = std::env::var("USERPROFILE") {
        let trimmed = profile.trim();
        if !trimmed.is_empty() {
            return resolve_data_dir_for_home(Path::new(trimmed));
        }
    }
    let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    resolve_data_dir_for_home(&home)
}

pub fn desktop_config_path() -> PathBuf {
    config_dir().join("desktop.json")
}

pub fn legacy_config_path() -> PathBuf {
    config_dir().join("config.json")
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

pub fn database_path() -> PathBuf {
    config_dir().join("auth.db")
}

pub fn dispatch_token_path() -> PathBuf {
    config_dir().join("local-dispatch-token")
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

/// Loads `<config_dir>/desktop.json` (falling back to `<config_dir>/config.json` for compatibility).
/// Also applies optional `FRIDAY_PORT` / `FRIDAY_WORKSPACE_DIR` env overrides without clobbering disk unless saved.
pub fn load_config() -> DesktopConfig {
    let mut cfg = read_json_file(&desktop_config_path())
        .or_else(|| read_json_file(&legacy_config_path()))
        .unwrap_or_default();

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

    // Auto-infer devSourceDir when empty: prefer `<workspace>/friday/dist-server`, fallback to `claudecodeui`.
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
    fn resolve_data_dir_prefers_friday_and_falls_back_to_cloudcli() {
        let unique = format!(
            "friday-datadir-test-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        );
        let home = std::env::temp_dir().join(unique);
        fs::create_dir_all(&home).expect("create fake home");

        // Fresh host -> ~/.friday
        assert_eq!(resolve_data_dir_for_home(&home), home.join(".friday"));

        // Legacy host with only ~/.cloudcli -> falls back to ~/.cloudcli
        fs::create_dir_all(home.join(".cloudcli")).expect("create .cloudcli");
        assert_eq!(resolve_data_dir_for_home(&home), home.join(".cloudcli"));

        // Once ~/.friday exists -> switches to ~/.friday
        fs::create_dir_all(home.join(".friday")).expect("create .friday");
        assert_eq!(resolve_data_dir_for_home(&home), home.join(".friday"));

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn infer_dev_source_dir_prefers_friday_over_claudecodeui() {
        let unique = format!(
            "friday-devsrc-test-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        );
        let ws = std::env::temp_dir().join(unique);
        fs::create_dir_all(&ws).expect("create fake workspace");

        // Neither exists -> None
        assert_eq!(infer_dev_source_dir(&ws), None);

        // Only legacy claudecodeui exists -> fallback to claudecodeui
        fs::create_dir_all(ws.join("claudecodeui").join("dist-server")).expect("create legacy dist-server");
        assert_eq!(infer_dev_source_dir(&ws), Some(ws.join("claudecodeui")));

        // Both friday and claudecodeui exist -> prefer friday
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
}
