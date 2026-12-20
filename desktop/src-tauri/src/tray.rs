use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuBuilder, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Wry};
use tauri_plugin_autostart::ManagerExt as AutostartManagerExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;

use crate::config::{
    append_app_log, config_dir, infer_dev_source_dir, is_friday_data_dir, logs_dir, save_config,
    server_log_path, suggested_default_workspace_dir, workbench_url, DesktopConfig,
};
use crate::server::{ServerManager, ServiceRunState, ServiceSnapshot};
use crate::theme::{detect_system_theme, SystemTheme};
use crate::workspace::{
    ensure_effective_workspace_initialized, initialize_friday_data_workspace, initialize_workspace,
};

pub const TRAY_ID: &str = "friday-tray";

const MENU_STATUS: &str = "status";
const MENU_OPEN_WORKBENCH: &str = "open_workbench";
const MENU_TOGGLE_SERVICE: &str = "toggle_service";
const MENU_RESTART_SERVICE: &str = "restart_service";
const MENU_SWITCH_WORKSPACE: &str = "switch_workspace";
const MENU_MUTE_NOTIFICATIONS: &str = "mute_notifications";
const MENU_TEST_NOTIFICATION: &str = "test_notification";
const MENU_AUTOSTART: &str = "autostart";
const MENU_DEV_MODE: &str = "dev_mode";
const MENU_VIEW_LOGS: &str = "view_logs";
const MENU_OPEN_CONFIG_DIR: &str = "open_config_dir";
const MENU_QUIT: &str = "quit";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayIconVisual {
    Running,
    Stopped,
}

pub struct TrayIconSet {
    dark_running: Image<'static>,
    dark_stopped: Image<'static>,
    light_running: Image<'static>,
    light_stopped: Image<'static>,
}

impl TrayIconSet {
    pub fn load() -> Result<Self, String> {
        let load_png = |bytes: &'static [u8]| -> Result<Image<'static>, String> {
            Image::from_bytes(bytes)
                .map(|img| img.to_owned())
                .map_err(|e| format!("Failed to decode tray icon PNG: {e}"))
        };
        Ok(Self {
            dark_running: load_png(include_bytes!("../icons/tray/tray-dark-running@2x.png"))?,
            dark_stopped: load_png(include_bytes!("../icons/tray/tray-dark-stopped@2x.png"))?,
            light_running: load_png(include_bytes!("../icons/tray/tray-light-running@2x.png"))?,
            light_stopped: load_png(include_bytes!("../icons/tray/tray-light-stopped@2x.png"))?,
        })
    }

    pub fn get(&self, theme: SystemTheme, visual: TrayIconVisual) -> Image<'static> {
        match (theme, visual) {
            (SystemTheme::Dark, TrayIconVisual::Running) => self.dark_running.clone(),
            (SystemTheme::Dark, TrayIconVisual::Stopped) => self.dark_stopped.clone(),
            (SystemTheme::Light, TrayIconVisual::Running) => self.light_running.clone(),
            (SystemTheme::Light, TrayIconVisual::Stopped) => self.light_stopped.clone(),
        }
    }
}

pub fn resolve_tray_visual(snapshot: &ServiceSnapshot) -> TrayIconVisual {
    if snapshot.is_running() {
        TrayIconVisual::Running
    } else {
        TrayIconVisual::Stopped
    }
}

pub fn format_tray_status_text(snapshot: &ServiceSnapshot) -> String {
    match snapshot.state {
        ServiceRunState::Stopped => "○ 已停止".to_string(),
        ServiceRunState::Starting => format!("◐ 启动中 · :{}…", snapshot.port),
        ServiceRunState::RunningManaged => {
            if snapshot.active_sessions > 0 {
                format!(
                    "● 运行中 · :{}（{} 个活跃会话）",
                    snapshot.port, snapshot.active_sessions
                )
            } else {
                format!("● 运行中 · :{}", snapshot.port)
            }
        }
        ServiceRunState::RunningExternal => {
            if snapshot.active_sessions > 0 {
                format!(
                    "● 运行中 · :{}（{} 个活跃会话 · 外部托管）",
                    snapshot.port, snapshot.active_sessions
                )
            } else {
                format!("● 运行中 · :{}（外部托管）", snapshot.port)
            }
        }
    }
}

pub fn format_tray_tooltip(snapshot: &ServiceSnapshot, status_text: &str, url: &str) -> String {
    match (&snapshot.state, &snapshot.last_error) {
        (ServiceRunState::Stopped, Some(err)) => format!("FRIDAY · {status_text}（{err}）"),
        (ServiceRunState::RunningManaged | ServiceRunState::RunningExternal, _) => {
            format!("FRIDAY · {status_text} · {url}")
        }
        _ => format!("FRIDAY · {status_text}"),
    }
}

pub struct TrayControls {
    pub tray: TrayIcon<Wry>,
    pub icons: TrayIconSet,
    pub status_item: MenuItem<Wry>,
    pub toggle_service_item: MenuItem<Wry>,
    pub restart_item: MenuItem<Wry>,
    pub mute_notifications_item: CheckMenuItem<Wry>,
    pub autostart_item: CheckMenuItem<Wry>,
    pub devmode_item: CheckMenuItem<Wry>,
    pub last_icon_key: Mutex<Option<(SystemTheme, TrayIconVisual)>>,
}

pub struct AppState {
    pub config: Mutex<DesktopConfig>,
    pub resource_dir: PathBuf,
    pub server: Mutex<ServerManager>,
    pub last_snapshot: Mutex<ServiceSnapshot>,
    pub last_notification_url: Mutex<Option<String>>,
    pub tray: Mutex<Option<Arc<TrayControls>>>,
}

impl AppState {
    pub fn new(config: DesktopConfig, resource_dir: PathBuf) -> Self {
        let port = config.port;
        Self {
            config: Mutex::new(config),
            resource_dir: resource_dir.clone(),
            server: Mutex::new(ServerManager::new(resource_dir)),
            last_snapshot: Mutex::new(ServiceSnapshot {
                state: ServiceRunState::Stopped,
                port,
                active_sessions: 0,
                last_error: None,
            }),
            last_notification_url: Mutex::new(None),
            tray: Mutex::new(None),
        }
    }
}

pub fn build_tray(app: &AppHandle<Wry>, cfg: &DesktopConfig) -> Result<Arc<TrayControls>, String> {
    let icons = TrayIconSet::load()?;
    let theme = detect_system_theme();

    let autostart_enabled = app
        .autolaunch()
        .is_enabled()
        .unwrap_or(cfg.auto_start);

    let status_item = MenuItem::with_id(app, MENU_STATUS, "○ 已停止", false, None::<&str>)
        .map_err(|e| e.to_string())?;
    let open_workbench_item =
        MenuItem::with_id(app, MENU_OPEN_WORKBENCH, "打开工作台", true, None::<&str>)
            .map_err(|e| e.to_string())?;
    let toggle_service_item =
        MenuItem::with_id(app, MENU_TOGGLE_SERVICE, "启动服务", true, None::<&str>)
            .map_err(|e| e.to_string())?;
    let restart_item =
        MenuItem::with_id(app, MENU_RESTART_SERVICE, "重启服务", true, None::<&str>)
            .map_err(|e| e.to_string())?;
    let switch_workspace_item =
        MenuItem::with_id(app, MENU_SWITCH_WORKSPACE, "切换工作目录…", true, None::<&str>)
            .map_err(|e| e.to_string())?;
    let mute_notifications_item = CheckMenuItem::with_id(
        app,
        MENU_MUTE_NOTIFICATIONS,
        "勿扰静音",
        true,
        cfg.mute_notifications,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let test_notification_item =
        MenuItem::with_id(app, MENU_TEST_NOTIFICATION, "发送测试通知", true, None::<&str>)
            .map_err(|e| e.to_string())?;
    let autostart_item = CheckMenuItem::with_id(
        app,
        MENU_AUTOSTART,
        "开机自启",
        true,
        autostart_enabled,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let devmode_item = CheckMenuItem::with_id(
        app,
        MENU_DEV_MODE,
        "开发者模式",
        true,
        cfg.dev_mode,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let view_logs_item = MenuItem::with_id(app, MENU_VIEW_LOGS, "查看日志", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let open_config_dir_item =
        MenuItem::with_id(app, MENU_OPEN_CONFIG_DIR, "打开配置目录", true, None::<&str>)
            .map_err(|e| e.to_string())?;
    let quit_item = MenuItem::with_id(app, MENU_QUIT, "退出 FRIDAY", true, None::<&str>)
        .map_err(|e| e.to_string())?;

    let sep1 = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
    let sep2 = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
    let sep3 = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;

    let menu: Menu<Wry> = MenuBuilder::new(app)
        .item(&status_item)
        .item(&open_workbench_item)
        .item(&sep1)
        .item(&toggle_service_item)
        .item(&restart_item)
        .item(&sep2)
        .item(&switch_workspace_item)
        .item(&mute_notifications_item)
        .item(&test_notification_item)
        .item(&autostart_item)
        .item(&devmode_item)
        .item(&view_logs_item)
        .item(&open_config_dir_item)
        .item(&sep3)
        .item(&quit_item)
        .build()
        .map_err(|e| e.to_string())?;

    let initial_icon = icons.get(theme, TrayIconVisual::Stopped);

    let tray = TrayIconBuilder::with_id(TRAY_ID)
        .icon(initial_icon)
        .tooltip("FRIDAY")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(|app_handle, event| {
            let id = event.id().as_ref().to_string();
            let handle = app_handle.clone();
            std::thread::spawn(move || {
                handle_menu_action(&handle, &id);
            });
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } = event
            {
                let handle = tray.app_handle().clone();
                std::thread::spawn(move || {
                    open_workbench_in_browser(&handle);
                });
            } else if let TrayIconEvent::Click {
                button: MouseButton::Middle,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let handle = tray.app_handle().clone();
                std::thread::spawn(move || {
                    open_workbench_in_browser(&handle);
                });
            }
        })
        .build(app)
        .map_err(|e| e.to_string())?;

    Ok(Arc::new(TrayControls {
        tray,
        icons,
        status_item,
        toggle_service_item,
        restart_item,
        mute_notifications_item,
        autostart_item,
        devmode_item,
        last_icon_key: Mutex::new(Some((theme, TrayIconVisual::Stopped))),
    }))
}

pub fn refresh_tray_ui(app: &AppHandle<Wry>, snapshot: &ServiceSnapshot) {
    let state = app.state::<AppState>();
    let tray_opt = state.tray.lock().ok().and_then(|g| g.clone());
    let Some(controls) = tray_opt else {
        return;
    };

    let theme = detect_system_theme();
    let visual = resolve_tray_visual(snapshot);

    let status_text = format_tray_status_text(snapshot);

    let _ = controls.status_item.set_text(&status_text);
    let url = {
        let cfg = state.config.lock().unwrap();
        workbench_url(&cfg)
    };
    let tooltip = format_tray_tooltip(snapshot, &status_text, &url);
    let _ = controls.tray.set_tooltip(Some(&tooltip));

    match snapshot.state {
        ServiceRunState::Stopped => {
            let _ = controls.toggle_service_item.set_text("启动服务");
            let _ = controls.toggle_service_item.set_enabled(true);
            let _ = controls.restart_item.set_enabled(false);
        }
        ServiceRunState::Starting => {
            let _ = controls.toggle_service_item.set_text("停止服务");
            let _ = controls.toggle_service_item.set_enabled(true);
            let _ = controls.restart_item.set_enabled(false);
        }
        ServiceRunState::RunningManaged => {
            let _ = controls.toggle_service_item.set_text("停止服务");
            let _ = controls.toggle_service_item.set_enabled(true);
            let _ = controls.restart_item.set_enabled(true);
        }
        ServiceRunState::RunningExternal => {
            let _ = controls.toggle_service_item.set_text("停止服务（外部托管）");
            let _ = controls.toggle_service_item.set_enabled(false);
            let _ = controls.restart_item.set_enabled(false);
        }
    }

    let mut last_key = controls.last_icon_key.lock().unwrap();
    if *last_key != Some((theme, visual)) {
        let icon = controls.icons.get(theme, visual);
        if controls.tray.set_icon(Some(icon)).is_ok() {
            *last_key = Some((theme, visual));
        }
    }
}

pub fn sync_snapshot_and_tray(app: &AppHandle<Wry>) -> ServiceSnapshot {
    let state = app.state::<AppState>();
    let cfg = state.config.lock().unwrap().clone();
    let snapshot = {
        let mut server = state.server.lock().unwrap();
        server.probe_snapshot(&cfg)
    };
    *state.last_snapshot.lock().unwrap() = snapshot.clone();
    refresh_tray_ui(app, &snapshot);
    snapshot
}

pub fn open_workbench_in_browser(app: &AppHandle<Wry>) {
    let state = app.state::<AppState>();
    let cfg = state.config.lock().unwrap().clone();
    let url = workbench_url(&cfg);
    if let Err(err) = app.opener().open_url(&url, None::<&str>) {
        append_app_log(&format!("Failed to open browser URL {url}: {err}"));
    }
}

pub fn prompt_and_set_workspace(app: &AppHandle<Wry>, _first_launch: bool) -> Option<PathBuf> {
    let state = app.state::<AppState>();
    let current_cfg = state.config.lock().unwrap().clone();

    let start_dir = current_cfg
        .workspace_dir
        .as_deref()
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .or_else(|| {
            let suggested = suggested_default_workspace_dir();
            if suggested.is_dir() {
                Some(suggested)
            } else {
                suggested.parent().map(PathBuf::from)
            }
        });

    let mut picker = app.dialog().file().set_title("选择 FRIDAY 工作目录");
    if let Some(dir) = start_dir {
        picker = picker.set_directory(dir);
    }

    let picked = picker
        .blocking_pick_folder()
        .and_then(|fp| fp.into_path().ok())?;

    let port = current_cfg.port;
    let picked_is_friday_data_dir = is_friday_data_dir(&picked);
    let init_res = if picked_is_friday_data_dir {
        initialize_friday_data_workspace(&picked, port)
    } else {
        initialize_workspace(&picked, port)
    };
    match init_res {
        Ok(summary) => {
            append_app_log(&format!(
                "Initialized workspace {} (created: {:?})",
                picked.display(),
                summary.created_files
            ));
        }
        Err(err) => {
            append_app_log(&format!("Workspace initialization failed: {err}"));
            show_error_dialog(app, "初始化工作目录失败", &err);
            return None;
        }
    }

    let mut candidate_cfg = state.config.lock().unwrap().clone();
    candidate_cfg.workspace_dir = if picked_is_friday_data_dir {
        None
    } else {
        Some(picked.to_string_lossy().to_string())
    };
    if candidate_cfg
        .dev_source_dir
        .as_deref()
        .unwrap_or("")
        .trim()
        .is_empty()
    {
        if let Some(candidate) = infer_dev_source_dir(&picked) {
            candidate_cfg.dev_source_dir = Some(candidate.to_string_lossy().to_string());
        }
    }
    if let Err(err) = save_config(&candidate_cfg) {
        append_app_log(&format!("Failed to save config: {err}"));
        show_error_dialog(app, "保存配置失败", &err);
        return None;
    }
    *state.config.lock().unwrap() = candidate_cfg;

    Some(picked)
}

pub fn start_managed_service(app: &AppHandle<Wry>, open_browser_on_ready: bool) {
    let state = app.state::<AppState>();
    let cfg = state.config.lock().unwrap().clone();

    match ensure_effective_workspace_initialized(&cfg) {
        Ok((mode, summary)) => {
            if !summary.created_files.is_empty() {
                append_app_log(&format!(
                    "Initialized effective workspace {:?} (created: {:?})",
                    mode, summary.created_files
                ));
            }
        }
        Err(err) => {
            append_app_log(&format!("Effective workspace initialization failed: {err}"));
            sync_snapshot_and_tray(app);
            show_error_dialog(app, "初始化工作目录失败", &err);
            return;
        }
    }

    let start_result = {
        let mut server = state.server.lock().unwrap();
        server.start(&cfg)
    };

    match start_result {
        Ok(ServiceRunState::Starting) => {
            sync_snapshot_and_tray(app);
            let wait_res = {
                let mut server = state.server.lock().unwrap();
                server.wait_until_ready(cfg.port, Duration::from_secs(20))
            };
            sync_snapshot_and_tray(app);
            match wait_res {
                Ok(()) => {
                    append_app_log(&format!("Server ready at {}", workbench_url(&cfg)));
                    if open_browser_on_ready && !crate::config::should_skip_browser_open() {
                        open_workbench_in_browser(app);
                    }
                }
                Err(err) => {
                    append_app_log(&format!("Server failed to become ready: {err}"));
                    show_error_dialog(app, "服务启动失败", &err);
                }
            }
        }
        Ok(ServiceRunState::RunningManaged) | Ok(ServiceRunState::RunningExternal) => {
            sync_snapshot_and_tray(app);
            if open_browser_on_ready && !crate::config::should_skip_browser_open() {
                open_workbench_in_browser(app);
            }
        }
        Ok(ServiceRunState::Stopped) => {
            sync_snapshot_and_tray(app);
        }
        Err(err) => {
            sync_snapshot_and_tray(app);
            show_error_dialog(app, "无法启动服务", &err);
        }
    }
}

fn confirm_if_active_sessions(app: &AppHandle<Wry>, action_label: &str) -> bool {
    let snapshot = sync_snapshot_and_tray(app);
    if snapshot.active_sessions == 0 {
        return true;
    }
    app.dialog()
        .message(format!(
            "当前检测到 {} 个活跃的 Agent / 终端会话。\n\n{} 将中断正在运行的托管会话，确定要继续吗？",
            snapshot.active_sessions, action_label
        ))
        .title(format!("FRIDAY · 确认{action_label}"))
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            format!("继续{action_label}"),
            "取消".to_string(),
        ))
        .blocking_show()
}

fn handle_menu_action(app: &AppHandle<Wry>, id: &str) {
    match id {
        MENU_OPEN_WORKBENCH => {
            let snapshot = sync_snapshot_and_tray(app);
            if !snapshot.is_running() && snapshot.state != ServiceRunState::Starting {
                start_managed_service(app, true);
            } else {
                open_workbench_in_browser(app);
            }
        }
        MENU_TOGGLE_SERVICE => {
            let state = app.state::<AppState>();
            let has_child = state.server.lock().unwrap().has_managed_child();
            if has_child {
                if !confirm_if_active_sessions(app, "停止服务") {
                    return;
                }
                state.server.lock().unwrap().stop();
                sync_snapshot_and_tray(app);
            } else {
                start_managed_service(app, false);
            }
        }
        MENU_RESTART_SERVICE => {
            if !confirm_if_active_sessions(app, "重启服务") {
                return;
            }
            let state = app.state::<AppState>();
            state.server.lock().unwrap().stop();
            sync_snapshot_and_tray(app);
            start_managed_service(app, false);
        }
        MENU_SWITCH_WORKSPACE => {
            let state = app.state::<AppState>();
            let had_managed = state.server.lock().unwrap().has_managed_child();
            if had_managed && !confirm_if_active_sessions(app, "切换工作目录并重启服务") {
                return;
            }
            if prompt_and_set_workspace(app, false).is_some() {
                let had_managed_now = state.server.lock().unwrap().has_managed_child();
                if had_managed_now {
                    state.server.lock().unwrap().stop();
                }
                start_managed_service(app, false);
            }
        }
        MENU_MUTE_NOTIFICATIONS => {
            let state = app.state::<AppState>();
            let prev_muted = state.config.lock().unwrap().mute_notifications;
            let desired = state
                .tray
                .lock()
                .ok()
                .and_then(|g| {
                    g.as_ref()
                        .and_then(|c| c.mute_notifications_item.is_checked().ok())
                })
                .unwrap_or(!prev_muted);
            let mut candidate_cfg = state.config.lock().unwrap().clone();
            candidate_cfg.mute_notifications = desired;
            if let Err(err) = save_config(&candidate_cfg) {
                append_app_log(&format!("Failed to save muteNotifications config: {err}"));
                if let Some(controls) = state.tray.lock().ok().and_then(|g| g.clone()) {
                    let _ = controls.mute_notifications_item.set_checked(prev_muted);
                }
                show_error_dialog(app, "保存勿扰静音设置失败", &err);
            } else {
                *state.config.lock().unwrap() = candidate_cfg;
                append_app_log(&format!("Notification mute set to {desired}"));
            }
        }
        MENU_TEST_NOTIFICATION => {
            crate::notifications::send_test_notification(app);
        }
        MENU_AUTOSTART => {
            let state = app.state::<AppState>();
            let prev_auto_start = state.config.lock().unwrap().auto_start;
            let desired = state
                .tray
                .lock()
                .ok()
                .and_then(|g| g.as_ref().and_then(|c| c.autostart_item.is_checked().ok()))
                .unwrap_or(prev_auto_start);
            let res = if desired {
                app.autolaunch().enable()
            } else {
                app.autolaunch().disable()
            };
            match res {
                Ok(()) => {
                    let mut candidate_cfg = state.config.lock().unwrap().clone();
                    candidate_cfg.auto_start = desired;
                    if let Err(err) = save_config(&candidate_cfg) {
                        append_app_log(&format!("Failed to save autostart config: {err}"));
                        // Roll back OS autostart & tray checkbox if persisting config failed.
                        let _ = if prev_auto_start {
                            app.autolaunch().enable()
                        } else {
                            app.autolaunch().disable()
                        };
                        if let Some(controls) = state.tray.lock().ok().and_then(|g| g.clone()) {
                            let _ = controls.autostart_item.set_checked(prev_auto_start);
                        }
                        show_error_dialog(app, "保存开机自启配置失败", &err);
                    } else {
                        *state.config.lock().unwrap() = candidate_cfg;
                        append_app_log(&format!("Autostart set to {desired}"));
                    }
                }
                Err(err) => {
                    append_app_log(&format!("Failed to update autostart: {err}"));
                    if let Some(controls) = state.tray.lock().ok().and_then(|g| g.clone()) {
                        let _ = controls.autostart_item.set_checked(prev_auto_start);
                    }
                    show_error_dialog(app, "开机自启设置失败", &err.to_string());
                }
            }
        }
        MENU_DEV_MODE => {
            handle_toggle_dev_mode(app);
        }
        MENU_VIEW_LOGS => {
            let log_dir = logs_dir();
            let _ = std::fs::create_dir_all(&log_dir);
            let log_file = server_log_path();
            if log_file.is_file() {
                let _ = app
                    .opener()
                    .open_path(log_file.to_string_lossy().to_string(), None::<&str>);
            } else {
                let _ = app
                    .opener()
                    .open_path(log_dir.to_string_lossy().to_string(), None::<&str>);
            }
        }
        MENU_OPEN_CONFIG_DIR => {
            let dir = config_dir();
            let _ = std::fs::create_dir_all(&dir);
            let _ = app
                .opener()
                .open_path(dir.to_string_lossy().to_string(), None::<&str>);
        }
        MENU_QUIT => {
            let state = app.state::<AppState>();
            let has_child = state.server.lock().unwrap().has_managed_child();
            if has_child && !confirm_if_active_sessions(app, "退出 FRIDAY") {
                return;
            }
            append_app_log("User requested quit; stopping managed server...");
            state.server.lock().unwrap().stop();
            app.exit(0);
        }
        _ => {}
    }
}

#[derive(Debug, PartialEq, Eq)]
enum DevModeTransition {
    Cancelled { revert_checked_to: bool },
    Commit { new_config: DesktopConfig, restart_managed: bool },
}

fn plan_dev_mode_transition(
    current: &DesktopConfig,
    desired: bool,
    chosen_source_dir: Option<PathBuf>,
    had_managed: bool,
    confirmed_restart: bool,
) -> DevModeTransition {
    if had_managed && !confirmed_restart {
        return DevModeTransition::Cancelled {
            revert_checked_to: current.dev_mode,
        };
    }

    let mut next = current.clone();
    next.dev_mode = desired;
    if desired {
        if let Some(dir) = chosen_source_dir {
            next.dev_source_dir = Some(dir.to_string_lossy().to_string());
        }
    }

    DevModeTransition::Commit {
        new_config: next,
        restart_managed: had_managed,
    }
}

fn set_devmode_checked(app: &AppHandle<Wry>, checked: bool) {
    let state = app.state::<AppState>();
    if let Some(controls) = state.tray.lock().ok().and_then(|g| g.clone()) {
        let _ = controls.devmode_item.set_checked(checked);
    }
}

fn handle_toggle_dev_mode(app: &AppHandle<Wry>) {
    let state = app.state::<AppState>();
    let current_cfg = state.config.lock().unwrap().clone();
    let prev_dev_mode = current_cfg.dev_mode;
    let desired = state
        .tray
        .lock()
        .ok()
        .and_then(|g| g.as_ref().and_then(|c| c.devmode_item.is_checked().ok()))
        .unwrap_or(!prev_dev_mode);

    let chosen_source_dir = if desired {
        // Ensure we have a valid claudecodeui source dir containing dist-server/server/index.js
        let valid_existing = current_cfg.dev_source_dir.as_deref().and_then(|d| {
            let p = PathBuf::from(d);
            if p.join("dist-server").join("server").join("index.js").is_file() {
                Some(p)
            } else {
                None
            }
        });

        let chosen_dir = match valid_existing {
            Some(p) => Some(p),
            None => {
                let mut picker = app
                    .dialog()
                    .file()
                    .set_title("选择本地 FRIDAY 源码目录（需包含 dist-server）");
                if let Some(ws) = current_cfg.workspace_dir.as_deref() {
                    let ws_path = PathBuf::from(ws);
                    if ws_path.is_dir() {
                        picker = picker.set_directory(ws_path);
                    }
                }
                picker
                    .blocking_pick_folder()
                    .and_then(|fp| fp.into_path().ok())
            }
        };

        let Some(source_dir) = chosen_dir else {
            set_devmode_checked(app, prev_dev_mode);
            return;
        };

        if !source_dir
            .join("dist-server")
            .join("server")
            .join("index.js")
            .is_file()
        {
            set_devmode_checked(app, prev_dev_mode);
            show_error_dialog(
                app,
                "无法开启开发者模式",
                &format!(
                    "所选目录 {} 缺少 dist-server/server/index.js，请先在该目录执行 npm run build。",
                    source_dir.display()
                ),
            );
            return;
        }

        Some(source_dir)
    } else {
        None
    };

    // Confirm BEFORE mutating config or saving desktop.json when a managed server is running.
    let had_managed = state.server.lock().unwrap().has_managed_child();
    let confirmed_restart = if had_managed {
        confirm_if_active_sessions(app, "切换运行模式并重启服务")
    } else {
        true
    };

    match plan_dev_mode_transition(
        &current_cfg,
        desired,
        chosen_source_dir,
        had_managed,
        confirmed_restart,
    ) {
        DevModeTransition::Cancelled { revert_checked_to } => {
            set_devmode_checked(app, revert_checked_to);
            append_app_log(&format!(
                "Cancelled dev_mode toggle (desired={desired}); reverted checkbox to {revert_checked_to} with zero config change"
            ));
        }
        DevModeTransition::Commit {
            new_config,
            restart_managed,
        } => {
            if let Err(err) = save_config(&new_config) {
                set_devmode_checked(app, prev_dev_mode);
                append_app_log(&format!("Failed to save dev_mode config: {err}"));
                show_error_dialog(app, "保存开发者模式配置失败", &err);
                return;
            }
            *state.config.lock().unwrap() = new_config.clone();
            if new_config.dev_mode {
                append_app_log(&format!(
                    "Developer mode enabled (devSourceDir={})",
                    new_config.dev_source_dir.as_deref().unwrap_or("")
                ));
            } else {
                append_app_log("Developer mode disabled (switching back to bundled runtime)");
            }

            if restart_managed {
                state.server.lock().unwrap().stop();
                start_managed_service(app, false);
            }
        }
    }
}

fn show_error_dialog(app: &AppHandle<Wry>, title: &str, message: &str) {
    append_app_log(&format!("[UI Error Dialog] {title}: {message}"));
    if crate::config::should_skip_browser_open() {
        return;
    }
    app.dialog()
        .message(message)
        .title(format!("FRIDAY · {title}"))
        .kind(MessageDialogKind::Error)
        .buttons(MessageDialogButtons::Ok)
        .blocking_show();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancelling_active_session_confirm_reverts_dev_mode_without_changing_config() {
        let initial = DesktopConfig {
            workspace_dir: Some("/tmp/ws".to_string()),
            dev_mode: false,
            dev_source_dir: Some("/tmp/ws/claudecodeui".to_string()),
            ..DesktopConfig::default()
        };

        let result = plan_dev_mode_transition(
            &initial,
            true,
            Some(PathBuf::from("/tmp/ws/claudecodeui")),
            true,
            false,
        );
        assert_eq!(
            result,
            DevModeTransition::Cancelled {
                revert_checked_to: false
            }
        );

        let initial_enabled = DesktopConfig {
            dev_mode: true,
            ..initial
        };
        let result_disable = plan_dev_mode_transition(&initial_enabled, false, None, true, false);
        assert_eq!(
            result_disable,
            DevModeTransition::Cancelled {
                revert_checked_to: true
            }
        );
    }

    #[test]
    fn confirming_dev_mode_toggle_commits_and_restarts_when_managed() {
        let initial = DesktopConfig {
            workspace_dir: Some("/tmp/ws".to_string()),
            dev_mode: false,
            dev_source_dir: None,
            ..DesktopConfig::default()
        };

        let result = plan_dev_mode_transition(
            &initial,
            true,
            Some(PathBuf::from("/tmp/ws/claudecodeui")),
            true,
            true,
        );
        match result {
            DevModeTransition::Commit {
                new_config,
                restart_managed,
            } => {
                assert!(new_config.dev_mode);
                assert_eq!(
                    new_config.dev_source_dir.as_deref(),
                    Some("/tmp/ws/claudecodeui")
                );
                assert!(restart_managed);
            }
            other => panic!("expected Commit, got {other:?}"),
        }
    }

    #[test]
    fn toggling_dev_mode_when_stopped_commits_without_restart() {
        let initial = DesktopConfig {
            dev_mode: true,
            ..DesktopConfig::default()
        };
        let result = plan_dev_mode_transition(&initial, false, None, false, true);
        match result {
            DevModeTransition::Commit {
                new_config,
                restart_managed,
            } => {
                assert!(!new_config.dev_mode);
                assert!(!restart_managed);
            }
            other => panic!("expected Commit, got {other:?}"),
        }
    }

    #[test]
    fn tray_visual_is_strictly_static_for_running_busy_starting_and_stopped() {
        let make_snapshot = |state: ServiceRunState, active_sessions: usize| ServiceSnapshot {
            state,
            port: 3001,
            active_sessions,
            last_error: None,
        };

        assert_eq!(
            resolve_tray_visual(&make_snapshot(ServiceRunState::Stopped, 0)),
            TrayIconVisual::Stopped
        );
        assert_eq!(
            resolve_tray_visual(&make_snapshot(ServiceRunState::Starting, 0)),
            TrayIconVisual::Stopped
        );
        assert_eq!(
            resolve_tray_visual(&make_snapshot(ServiceRunState::RunningManaged, 0)),
            TrayIconVisual::Running
        );
        assert_eq!(
            resolve_tray_visual(&make_snapshot(ServiceRunState::RunningManaged, 3)),
            TrayIconVisual::Running
        );
        assert_eq!(
            resolve_tray_visual(&make_snapshot(ServiceRunState::RunningExternal, 2)),
            TrayIconVisual::Running
        );
    }

    #[test]
    fn tray_icon_set_loads_all_static_light_and_dark_icons() {
        let icons = TrayIconSet::load().expect("static tray icons should decode");
        for theme in [SystemTheme::Dark, SystemTheme::Light] {
            for visual in [TrayIconVisual::Running, TrayIconVisual::Stopped] {
                let img = icons.get(theme, visual);
                assert!(img.width() > 0 && img.height() > 0);
            }
        }
    }

    #[test]
    fn tray_status_text_and_tooltip_preserve_running_stopped_and_session_info() {
        let stopped_err = ServiceSnapshot {
            state: ServiceRunState::Stopped,
            port: 3001,
            active_sessions: 0,
            last_error: Some("port busy".to_string()),
        };
        let stopped_text = format_tray_status_text(&stopped_err);
        assert_eq!(stopped_text, "○ 已停止");
        assert_eq!(
            format_tray_tooltip(&stopped_err, &stopped_text, "http://127.0.0.1:3001"),
            "FRIDAY · ○ 已停止（port busy）"
        );

        let starting = ServiceSnapshot {
            state: ServiceRunState::Starting,
            port: 3001,
            active_sessions: 0,
            last_error: None,
        };
        let starting_text = format_tray_status_text(&starting);
        assert_eq!(starting_text, "◐ 启动中 · :3001…");
        assert_eq!(
            format_tray_tooltip(&starting, &starting_text, "http://127.0.0.1:3001"),
            "FRIDAY · ◐ 启动中 · :3001…"
        );

        let running_managed = ServiceSnapshot {
            state: ServiceRunState::RunningManaged,
            port: 3001,
            active_sessions: 4,
            last_error: None,
        };
        let managed_text = format_tray_status_text(&running_managed);
        assert_eq!(managed_text, "● 运行中 · :3001（4 个活跃会话）");
        assert_eq!(
            format_tray_tooltip(&running_managed, &managed_text, "http://127.0.0.1:3001"),
            "FRIDAY · ● 运行中 · :3001（4 个活跃会话） · http://127.0.0.1:3001"
        );

        let running_external = ServiceSnapshot {
            state: ServiceRunState::RunningExternal,
            port: 3001,
            active_sessions: 2,
            last_error: None,
        };
        let external_text = format_tray_status_text(&running_external);
        assert_eq!(external_text, "● 运行中 · :3001（2 个活跃会话 · 外部托管）");
        assert_eq!(
            format_tray_tooltip(&running_external, &external_text, "http://127.0.0.1:3001"),
            "FRIDAY · ● 运行中 · :3001（2 个活跃会话 · 外部托管） · http://127.0.0.1:3001"
        );
    }
}
