mod config;
mod notifications;
mod server;
mod theme;
mod tray;
mod workspace;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tauri::{AppHandle, Manager, RunEvent, Wry};
use tauri_plugin_autostart::MacosLauncher;

use crate::config::{append_app_log, load_config};
use crate::server::install_signal_handlers;
use crate::tray::{
    build_tray, open_workbench_in_browser, prompt_and_set_workspace, start_managed_service,
    sync_snapshot_and_tray, AppState,
};

#[cfg(windows)]
fn strip_windows_verbatim(path: PathBuf) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{unc}"));
    }
    if let Some(normal) = raw.strip_prefix(r"\\?\") {
        return PathBuf::from(normal);
    }
    path
}

#[cfg(not(windows))]
fn strip_windows_verbatim(path: PathBuf) -> PathBuf {
    path
}

fn resolve_resource_dir(app: &AppHandle<Wry>) -> PathBuf {
    if let Ok(dir) = app.path().resource_dir() {
        let dir = strip_windows_verbatim(dir);
        if dir.join("runtime").is_dir() {
            return dir;
        }
    }

    if let Ok(exe) = std::env::current_exe() {
        let exe = strip_windows_verbatim(exe.canonicalize().unwrap_or(exe));
        // macOS bundle layout: FRIDAY.app/Contents/MacOS/friday-desktop -> FRIDAY.app/Contents/Resources
        if let Some(macos_dir) = exe.parent() {
            if let Some(contents_dir) = macos_dir.parent() {
                let resources = contents_dir.join("Resources");
                if resources.join("runtime").is_dir() {
                    return resources;
                }
            }
            // Windows / Linux install layout: <installDir>/friday-desktop.exe -> <installDir>/runtime
            if macos_dir.join("runtime").is_dir() {
                return macos_dir.to_path_buf();
            }
        }
        // Cargo dev layout: src-tauri/target/debug/friday-desktop -> src-tauri/resources
        if let Some(target_profile) = exe.parent() {
            if let Some(target_dir) = target_profile.parent() {
                if let Some(src_tauri_dir) = target_dir.parent() {
                    let dev_res = src_tauri_dir.join("resources");
                    if dev_res.join("runtime").is_dir() {
                        return dev_res;
                    }
                }
            }
        }
    }

    strip_windows_verbatim(
        app.path()
            .resource_dir()
            .unwrap_or_else(|_| std::env::current_dir().unwrap_or_default()),
    )
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    install_signal_handlers();
    let shutdown_flag = Arc::new(AtomicBool::new(false));
    let listener_shutdown = Arc::clone(&shutdown_flag);

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec![]),
        ))
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            append_app_log("Secondary instance launch detected; opening workbench URL in browser");
            open_workbench_in_browser(app);
        }))
        .setup(|app| {
            #[cfg(target_os = "macos")]
            {
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            }

            let cfg = load_config();
            let resource_dir = resolve_resource_dir(app.handle());

            append_app_log(&format!(
                "FRIDAY Desktop starting (port={}, devMode={}, resourceDir={})",
                cfg.port,
                cfg.dev_mode,
                resource_dir.display()
            ));

            app.manage(AppState::new(cfg.clone(), resource_dir));

            // Register macOS UNUserNotificationCenter delegate & request Alert/Sound/Badge permission early.
            notifications::init_native_notifications(app.handle());

            let controls = build_tray(app.handle(), &cfg)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
            {
                let state = app.state::<AppState>();
                *state.tray.lock().unwrap() = Some(controls);
            }

            // Startup flow on background thread so macOS event loop initializes tray immediately.
            let startup_handle = app.handle().clone();
            std::thread::spawn(move || {
                let needs_workspace = {
                    let state = startup_handle.state::<AppState>();
                    let cfg = state.config.lock().unwrap();
                    cfg.workspace_dir
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .is_none()
                };

                if needs_workspace {
                    // Slight delay so the macOS menu bar icon is visible before showing the welcome dialog.
                    std::thread::sleep(Duration::from_millis(350));
                    if prompt_and_set_workspace(&startup_handle, true).is_none() {
                        append_app_log("User cancelled initial workspace selection; staying stopped in tray");
                        sync_snapshot_and_tray(&startup_handle, false);
                        return;
                    }
                }

                start_managed_service(&startup_handle, true);
            });

            // Background status, active-session, dark/light theme & running-dino animation monitor.
            let monitor_handle = app.handle().clone();
            std::thread::spawn(move || {
                let mut tick: u64 = 0;
                loop {
                    std::thread::sleep(Duration::from_millis(700));
                    tick = tick.wrapping_add(1);
                    let anim_phase = tick % 2 == 0;

                    // Full HTTP health + active-session probe every ~2.8s (4 ticks), lightweight animation refresh every tick when busy.
                    let should_probe = tick % 4 == 0;
                    if should_probe {
                        sync_snapshot_and_tray(&monitor_handle, anim_phase);
                    } else {
                        let state = monitor_handle.state::<AppState>();
                        let last = state.last_snapshot.lock().unwrap().clone();
                        if last.any_busy || last.state == crate::server::ServiceRunState::Starting {
                            crate::tray::refresh_tray_ui(&monitor_handle, &last, anim_phase);
                        }
                    }
                }
            });

            // Background SSE subscriber for native OS notifications (auto-reconnects with backoff).
            notifications::spawn_notification_listener(app.handle().clone(), listener_shutdown);

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building FRIDAY desktop application");

    app.run(move |app_handle, event| {
        if let RunEvent::Exit = event {
            shutdown_flag.store(true, Ordering::SeqCst);
            append_app_log("Application exiting; ensuring managed server is stopped");
            let state = app_handle.state::<AppState>();
            state.server.lock().unwrap().stop();
        }
    });
}
