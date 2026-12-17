use std::collections::VecDeque;
#[cfg(target_os = "macos")]
use std::ffi::{c_char, c_int, CStr, CString};
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
#[cfg(target_os = "macos")]
use std::sync::OnceLock;
use std::time::Duration;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Wry};
#[cfg(not(target_os = "macos"))]
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;

use crate::config::{append_app_log, config_dir, dispatch_token_path, workbench_url, DesktopConfig};
use crate::tray::AppState;

const FOCUS_CLIENT_TIMEOUT: Duration = Duration::from_millis(800);
const AVATAR_FETCH_TIMEOUT: Duration = Duration::from_millis(1500);
const MAX_AVATAR_BYTES: u64 = 2 * 1024 * 1024;
const PNG_MAGIC: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
const TEST_NOTIFICATION_POKEMON_ID: u32 = 493;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotificationClickTarget {
    pub port: u16,
    pub channel_id: Option<String>,
    pub message_id: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct FocusClientRequest<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    channel_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message_id: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FocusClientResponse {
    #[serde(default)]
    focused_existing: bool,
    #[serde(default)]
    client_count: usize,
}

fn percent_decode_query_value(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                if let (Some(hi), Some(lo)) = (
                    (bytes[i + 1] as char).to_digit(16),
                    (bytes[i + 2] as char).to_digit(16),
                ) {
                    out.push(((hi << 4) | lo) as u8);
                    i += 3;
                } else {
                    out.push(b'%');
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Parses port, `channelId`, and `messageId` from a notification deep-link URL
/// (e.g. `http://friday.localhost:3001/?openGroup=1&channelId=project%3Alocal%3Atask-management&messageId=42`).
pub fn parse_notification_click_url(url: &str, fallback_port: u16) -> NotificationClickTarget {
    let trimmed = url.trim();
    let without_fragment = trimmed.split('#').next().unwrap_or(trimmed);
    let (before_query, query_opt) = match without_fragment.split_once('?') {
        Some((head, q)) => (head, Some(q)),
        None => (without_fragment, None),
    };

    let after_scheme = before_query
        .strip_prefix("http://")
        .or_else(|| before_query.strip_prefix("https://"))
        .unwrap_or(before_query);
    let authority = after_scheme.split('/').next().unwrap_or("");
    let port = authority
        .rsplit_once(':')
        .and_then(|(_, port_str)| port_str.parse::<u16>().ok())
        .filter(|&p| p > 0)
        .unwrap_or(fallback_port);

    let mut channel_id = None;
    let mut message_id = None;

    if let Some(query) = query_opt {
        for pair in query.split('&') {
            if pair.is_empty() {
                continue;
            }
            let (raw_key, raw_val) = match pair.split_once('=') {
                Some((k, v)) => (k, v),
                None => (pair, ""),
            };
            match raw_key {
                "channelId" => {
                    let decoded = percent_decode_query_value(raw_val);
                    let clean = decoded.trim();
                    if !clean.is_empty() {
                        channel_id = Some(clean.to_string());
                    }
                }
                "messageId" => {
                    let decoded = percent_decode_query_value(raw_val);
                    if let Ok(parsed) = decoded.trim().parse::<i64>() {
                        if parsed > 0 {
                            message_id = Some(parsed);
                        }
                    }
                }
                _ => {}
            }
        }
    }

    NotificationClickTarget {
        port,
        channel_id,
        message_id,
    }
}

fn request_focus_existing_client(target: &NotificationClickTarget) -> bool {
    let url = format!("http://127.0.0.1:{}/api/group/focus-client", target.port);
    let token = fs::read_to_string(dispatch_token_path())
        .ok()
        .map(|raw| raw.trim().to_string())
        .filter(|s| !s.is_empty());

    let agent = ureq::AgentBuilder::new()
        .timeout_connect(FOCUS_CLIENT_TIMEOUT)
        .timeout_read(FOCUS_CLIENT_TIMEOUT)
        .timeout(FOCUS_CLIENT_TIMEOUT)
        .build();

    let mut req = agent.post(&url);
    if let Some(ref tok) = token {
        req = req.set("X-Dispatch-Token", tok);
    }

    let payload = FocusClientRequest {
        channel_id: target.channel_id.as_deref(),
        message_id: target.message_id,
    };

    match req.send_json(&payload) {
        Ok(resp) if (200..300).contains(&resp.status()) => {
            match resp.into_json::<FocusClientResponse>() {
                Ok(parsed) => {
                    append_app_log(&format!(
                        "POST /api/group/focus-client responded: focusedExisting={} clientCount={} channelId={:?}",
                        parsed.focused_existing, parsed.client_count, target.channel_id
                    ));
                    parsed.focused_existing
                }
                Err(err) => {
                    append_app_log(&format!(
                        "Failed to parse /api/group/focus-client response: {err}"
                    ));
                    false
                }
            }
        }
        Ok(resp) => {
            append_app_log(&format!(
                "POST /api/group/focus-client returned HTTP {}",
                resp.status()
            ));
            false
        }
        Err(err) => {
            append_app_log(&format!(
                "POST /api/group/focus-client failed (will fallback to open_url): {err}"
            ));
            false
        }
    }
}

#[cfg(target_os = "macos")]
const MACOS_BROWSER_ORDER: [&str; 5] = [
    "Google Chrome",
    "Arc",
    "Safari",
    "Microsoft Edge",
    "Brave Browser",
];

#[cfg(target_os = "macos")]
pub fn build_single_browser_focus_script(browser: &str, port: u16) -> String {
    let url_matcher = format!(
        r##"on isFridayUrl(u)
    if u is missing value then return false
    set s to u as text
    set hosts to {{"friday.localhost:{port}", "127.0.0.1:{port}", "localhost:{port}"}}
    repeat with h in hosts
        set hText to h as text
        if (s contains ("//" & hText & "/")) or (s contains ("//" & hText & "?")) or (s contains ("//" & hText & "#")) or (s ends with ("//" & hText)) then
            return true
        end if
    end repeat
    return false
end isFridayUrl"##
    );

    match browser {
        "Safari" => format!(
            r#"{url_matcher}
tell application "Safari"
    repeat with w in windows
        repeat with t in tabs of w
            if my isFridayUrl(URL of t) then
                set current tab of w to t
                set index of w to 1
                activate
                return "FOUND"
            end if
        end repeat
    end repeat
end tell
return ""
"#
        ),
        "Arc" => format!(
            r#"{url_matcher}
tell application "Arc"
    repeat with w in windows
        repeat with t in tabs of w
            if my isFridayUrl(URL of t) then
                tell t to select
                set index of w to 1
                activate
                return "FOUND"
            end if
        end repeat
    end repeat
end tell
return ""
"#
        ),
        _ => format!(
            r#"{url_matcher}
tell application "{browser}"
    repeat with w in windows
        set tabIdx to 0
        repeat with t in tabs of w
            set tabIdx to tabIdx + 1
            if my isFridayUrl(URL of t) then
                set active tab index of w to tabIdx
                set index of w to 1
                activate
                return "FOUND"
            end if
        end repeat
    end repeat
end tell
return ""
"#
        ),
    }
}

#[cfg(target_os = "macos")]
fn list_running_macos_browsers() -> Vec<&'static str> {
    let output = match std::process::Command::new("osascript")
        .args([
            "-e",
            r#"tell application "System Events" to get name of every application process"#,
        ])
        .output()
    {
        Ok(out) if out.status.success() => out,
        Ok(out) => {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            append_app_log(&format!(
                "System Events browser list exited with {}: {stderr}",
                out.status
            ));
            return Vec::new();
        }
        Err(err) => {
            append_app_log(&format!("Failed to list running browsers via osascript: {err}"));
            return Vec::new();
        }
    };

    let stdout = String::from_utf8_lossy(&output.stdout);
    let running_names: Vec<&str> = stdout.split(',').map(str::trim).collect();
    MACOS_BROWSER_ORDER
        .iter()
        .copied()
        .filter(|browser| running_names.iter().any(|name| name == browser))
        .collect()
}

#[cfg(target_os = "macos")]
fn focus_existing_macos_browser_tab(port: u16) -> bool {
    let running_browsers = list_running_macos_browsers();
    if running_browsers.is_empty() {
        append_app_log(&format!(
            "No supported macOS browsers currently running for port={port}; will fallback to open_url"
        ));
        return false;
    }

    for browser in running_browsers {
        let script = build_single_browser_focus_script(browser, port);
        match std::process::Command::new("osascript")
            .arg("-e")
            .arg(&script)
            .output()
        {
            Ok(output) if output.status.success() => {
                if String::from_utf8_lossy(&output.stdout).trim() == "FOUND" {
                    append_app_log(&format!(
                        "Activated existing FRIDAY browser tab via osascript (browser={browser}, port={port})"
                    ));
                    return true;
                }
            }
            Ok(output) => {
                let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                append_app_log(&format!(
                    "osascript check for {browser} exited with {}: {stderr}",
                    output.status
                ));
            }
            Err(err) => {
                append_app_log(&format!(
                    "Failed to invoke osascript for {browser}: {err}"
                ));
            }
        }
    }

    append_app_log(&format!(
        "No existing FRIDAY browser tab found across running browsers for port={port}; will fallback to open_url"
    ));
    false
}

/// Handles a click on a native notification: first tries to focus an already-open FRIDAY
/// workbench tab via `POST /api/group/focus-client` + existing browser tab activation,
/// falling back to opening a new browser tab only when no existing tab can be focused.
pub fn handle_notification_click(app: &AppHandle<Wry>, url: &str) {
    let fallback_port = {
        let state = app.state::<AppState>();
        let guard = state.config.lock().unwrap();
        guard.port
    };
    let target = parse_notification_click_url(url, fallback_port);
    let focused_existing = request_focus_existing_client(&target);

    if focused_existing {
        #[cfg(target_os = "macos")]
        {
            if focus_existing_macos_browser_tab(target.port) {
                return;
            }
        }
    }

    append_app_log(&format!("Opening notification target URL in browser: {url}"));
    if let Err(err) = app.opener().open_url(url, None::<&str>) {
        append_app_log(&format!(
            "Failed to open notification URL {url} in browser: {err}"
        ));
    }
}

/// Returns the local cache directory for downloaded notification Pokémon avatars
/// (`~/.friday/cache/notif-avatars`, respecting `FRIDAY_DATA_DIR` / `HOME`).
pub fn notif_avatar_cache_dir() -> PathBuf {
    config_dir().join("cache").join("notif-avatars")
}

fn is_valid_png_bytes(bytes: &[u8]) -> bool {
    bytes.len() >= 24 && bytes.starts_with(&PNG_MAGIC)
}

fn is_valid_png_file(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() || meta.len() < 24 {
        return false;
    }
    let Ok(mut file) = fs::File::open(path) else {
        return false;
    };
    let mut header = [0u8; 8];
    file.read_exact(&mut header).is_ok() && header == PNG_MAGIC
}

/// Builds candidate local filesystem paths for a Pokémon avatar sprite across dev mode,
/// bundled `.app` resources (`runtime/app/dist/...`, `runtime/public/...`), and workspace checkouts.
pub fn build_local_pokemon_avatar_candidates(
    pokemon_id: u32,
    resource_dir: &Path,
    cfg: &DesktopConfig,
) -> Vec<PathBuf> {
    let filename = format!("{pokemon_id}.png");
    let mut candidates = Vec::new();

    if let Some(dev_dir) = cfg
        .dev_source_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let dev_root = PathBuf::from(dev_dir);
        candidates.push(dev_root.join("public").join("avatars").join("pokemon").join(&filename));
        candidates.push(dev_root.join("dist").join("avatars").join("pokemon").join(&filename));
    }

    candidates.push(
        resource_dir
            .join("runtime")
            .join("app")
            .join("dist")
            .join("avatars")
            .join("pokemon")
            .join(&filename),
    );
    candidates.push(
        resource_dir
            .join("runtime")
            .join("app")
            .join("public")
            .join("avatars")
            .join("pokemon")
            .join(&filename),
    );
    candidates.push(
        resource_dir
            .join("runtime")
            .join("public")
            .join("avatars")
            .join("pokemon")
            .join(&filename),
    );
    candidates.push(
        resource_dir
            .join("public")
            .join("avatars")
            .join("pokemon")
            .join(&filename),
    );

    if let Some(ws_dir) = cfg
        .workspace_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        candidates.push(
            PathBuf::from(ws_dir)
                .join("friday")
                .join("public")
                .join("avatars")
                .join("pokemon")
                .join(&filename),
        );
    }

    candidates
}

fn fetch_pokemon_avatar_to_cache(
    pokemon_id: u32,
    port: u16,
    cache_dir: &Path,
) -> Option<PathBuf> {
    if port == 0 {
        return None;
    }
    let url = format!("http://127.0.0.1:{port}/avatars/pokemon/{pokemon_id}.png");
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(AVATAR_FETCH_TIMEOUT)
        .timeout_read(AVATAR_FETCH_TIMEOUT)
        .timeout(AVATAR_FETCH_TIMEOUT)
        .build();

    let resp = match agent.get(&url).call() {
        Ok(r) if r.status() == 200 => r,
        Ok(r) => {
            append_app_log(&format!(
                "Notification avatar fetch returned HTTP {} for id={pokemon_id} ({url})",
                r.status()
            ));
            return None;
        }
        Err(err) => {
            append_app_log(&format!(
                "Notification avatar fetch failed for id={pokemon_id} (degrading to no avatar): {err}"
            ));
            return None;
        }
    };

    let mut bytes = Vec::new();
    if let Err(err) = resp.into_reader().take(MAX_AVATAR_BYTES).read_to_end(&mut bytes) {
        append_app_log(&format!(
            "Notification avatar read failed for id={pokemon_id}: {err}"
        ));
        return None;
    }

    if !is_valid_png_bytes(&bytes) {
        append_app_log(&format!(
            "Notification avatar response for id={pokemon_id} is not a valid PNG ({} bytes)",
            bytes.len()
        ));
        return None;
    }

    if let Err(err) = fs::create_dir_all(cache_dir) {
        append_app_log(&format!(
            "Failed to create notification avatar cache dir {}: {err}",
            cache_dir.display()
        ));
        return None;
    }

    let final_path = cache_dir.join(format!("{pokemon_id}.png"));
    let tmp_path = cache_dir.join(format!(
        ".{pokemon_id}.{}.tmp",
        Utc::now().timestamp_nanos_opt().unwrap_or(0)
    ));
    if let Err(err) = fs::write(&tmp_path, &bytes) {
        append_app_log(&format!(
            "Failed to write notification avatar cache temp file {}: {err}",
            tmp_path.display()
        ));
        return None;
    }
    if let Err(err) = fs::rename(&tmp_path, &final_path) {
        let _ = fs::remove_file(&tmp_path);
        if is_valid_png_file(&final_path) {
            return Some(final_path);
        }
        append_app_log(&format!(
            "Failed to finalize notification avatar cache {}: {err}",
            final_path.display()
        ));
        return None;
    }

    Some(final_path)
}

/// Resolves a local PNG path for `pokemon_id`:
/// 1. Local dev/bundled `public/avatars/pokemon/{id}.png` & `runtime/.../avatars/pokemon/{id}.png`;
/// 2. Existing cached file in `cache_dir/{id}.png`;
/// 3. Short-timeout (1.5s) HTTP fallback from `http://127.0.0.1:{port}/avatars/pokemon/{id}.png`
///    written atomically into `cache_dir/{id}.png`.
pub fn resolve_pokemon_avatar_path_with_cache(
    pokemon_id: u32,
    resource_dir: &Path,
    cfg: &DesktopConfig,
    cache_dir: &Path,
) -> Option<PathBuf> {
    if pokemon_id == 0 || pokemon_id > 100_000 {
        return None;
    }

    for candidate in build_local_pokemon_avatar_candidates(pokemon_id, resource_dir, cfg) {
        if is_valid_png_file(&candidate) {
            return Some(candidate);
        }
    }

    let cached_path = cache_dir.join(format!("{pokemon_id}.png"));
    if is_valid_png_file(&cached_path) {
        return Some(cached_path);
    }

    fetch_pokemon_avatar_to_cache(pokemon_id, cfg.port, cache_dir)
}

pub fn resolve_pokemon_avatar_path(
    pokemon_id: u32,
    resource_dir: &Path,
    cfg: &DesktopConfig,
) -> Option<PathBuf> {
    resolve_pokemon_avatar_path_with_cache(pokemon_id, resource_dir, cfg, &notif_avatar_cache_dir())
}

#[cfg(target_os = "macos")]
mod mac_native {
    use super::*;

    type LogCallback = extern "C" fn(*const c_char);
    type ClickCallback = extern "C" fn(*const c_char);

    extern "C" {
        fn friday_mac_notifications_init(log_cb: LogCallback, click_cb: ClickCallback) -> c_int;
        fn friday_mac_notifications_send(
            identifier: *const c_char,
            title: *const c_char,
            body: *const c_char,
            url: *const c_char,
            avatar_path: *const c_char,
            sender_name: *const c_char,
            conversation_id: *const c_char,
        ) -> c_int;
        #[cfg(test)]
        fn friday_mac_render_avatar_png(
            src_path: *const c_char,
            dst_path: *const c_char,
        ) -> c_int;
    }

    static APP_HANDLE: OnceLock<AppHandle<Wry>> = OnceLock::new();

    extern "C" fn on_objc_log(msg: *const c_char) {
        if msg.is_null() {
            return;
        }
        if let Ok(text) = unsafe { CStr::from_ptr(msg) }.to_str() {
            append_app_log(text);
        }
    }

    extern "C" fn on_objc_click(url_ptr: *const c_char) {
        if url_ptr.is_null() {
            return;
        }
        let Ok(url_str) = unsafe { CStr::from_ptr(url_ptr) }.to_str() else {
            return;
        };
        let url = url_str.trim().to_string();
        if url.is_empty() {
            return;
        }
        if let Some(app) = APP_HANDLE.get().cloned() {
            std::thread::spawn(move || {
                handle_notification_click(&app, &url);
            });
        }
    }

    pub fn init(app: &AppHandle<Wry>) {
        let _ = APP_HANDLE.set(app.clone());
        let rc = unsafe { friday_mac_notifications_init(on_objc_log, on_objc_click) };
        append_app_log(&format!("macOS native notification init returned code={rc}"));
    }

    pub fn send(
        id: &str,
        title: &str,
        body: &str,
        target_url: &str,
        avatar_path: Option<&Path>,
        sender_name: Option<&str>,
        conversation_id: Option<&str>,
    ) -> Result<(), String> {
        let c_id = CString::new(id).map_err(|e| format!("Invalid notification id: {e}"))?;
        let c_title =
            CString::new(title).map_err(|e| format!("Invalid notification title: {e}"))?;
        let c_body = CString::new(body).map_err(|e| format!("Invalid notification body: {e}"))?;
        let c_url =
            CString::new(target_url).map_err(|e| format!("Invalid notification url: {e}"))?;
        let c_avatar = avatar_path
            .and_then(|p| p.to_str())
            .filter(|s| !s.is_empty())
            .and_then(|s| CString::new(s).ok());
        let c_sender = sender_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .and_then(|s| CString::new(s).ok());
        let c_conv = conversation_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .and_then(|s| CString::new(s).ok());

        let rc = unsafe {
            friday_mac_notifications_send(
                c_id.as_ptr(),
                c_title.as_ptr(),
                c_body.as_ptr(),
                c_url.as_ptr(),
                c_avatar.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()),
                c_sender.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()),
                c_conv.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()),
            )
        };
        match rc {
            0 => Ok(()),
            -1 => Err("当前进程未运行在 macOS .app bundle 中，已安全跳过原生通知".to_string()),
            other => Err(format!("UNUserNotificationCenter 提交异常 (code={other})")),
        }
    }

    #[cfg(test)]
    pub fn raw_init_for_test() -> c_int {
        unsafe { friday_mac_notifications_init(on_objc_log, on_objc_click) }
    }

    #[cfg(test)]
    pub fn render_avatar_png_for_test(src: &Path, dst: &Path) -> c_int {
        let c_src = CString::new(src.to_str().unwrap_or("")).expect("valid src path");
        let c_dst = CString::new(dst.to_str().unwrap_or("")).expect("valid dst path");
        unsafe { friday_mac_render_avatar_png(c_src.as_ptr(), c_dst.as_ptr()) }
    }
}

/// Initializes platform-native notification support (registers macOS UNUserNotificationCenterDelegate
/// and requests Alert+Sound+Badge authorization at app startup).
pub fn init_native_notifications(app: &AppHandle<Wry>) {
    #[cfg(target_os = "macos")]
    {
        mac_native::init(app);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
    }
}

pub struct NativeNotificationPayload<'a> {
    pub id: &'a str,
    pub title: &'a str,
    pub body: &'a str,
    pub target_url: &'a str,
    pub avatar_path: Option<&'a Path>,
    pub sender_name: Option<&'a str>,
    pub conversation_id: Option<&'a str>,
}

pub fn dispatch_native_notification(
    app: &AppHandle<Wry>,
    payload: &NativeNotificationPayload<'_>,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        mac_native::send(
            payload.id,
            payload.title,
            payload.body,
            payload.target_url,
            payload.avatar_path,
            payload.sender_name,
            payload.conversation_id,
        )
    }
    #[cfg(not(target_os = "macos"))]
    {
        app.notification()
            .builder()
            .title(payload.title)
            .body(payload.body)
            .show()
            .map_err(|e| e.to_string())
    }
}

pub fn build_test_notification_url(cfg: &DesktopConfig) -> String {
    format!("{}/?openGroup=1&testNotification=1", workbench_url(cfg))
}

/// Sends an immediate test notification triggered from the tray menu so users can verify
/// OS banner presentation (Plan C minimal copy + Pokémon avatar) and click-through navigation.
pub fn send_test_notification(app: &AppHandle<Wry>) {
    let (cfg, resource_dir) = {
        let state = app.state::<AppState>();
        let guard = state.config.lock().unwrap();
        (guard.clone(), state.resource_dir.clone())
    };
    let id = format!("friday-test-{}", Utc::now().timestamp_millis());
    let title = "阿尔宙斯";
    let body = "发来一条测试提醒";
    let target_url = build_test_notification_url(&cfg);
    let avatar_path = resolve_pokemon_avatar_path(TEST_NOTIFICATION_POKEMON_ID, &resource_dir, &cfg);

    {
        let state = app.state::<AppState>();
        *state.last_notification_url.lock().unwrap() = Some(target_url.clone());
    }

    if cfg.mute_notifications {
        append_app_log(&format!(
            "Sending manual test notification id={id} (note: muteNotifications=true, manual test bypasses mute) pokemonId={TEST_NOTIFICATION_POKEMON_ID} avatar={:?} url={target_url}",
            avatar_path
        ));
    } else {
        append_app_log(&format!(
            "Sending manual test notification id={id} pokemonId={TEST_NOTIFICATION_POKEMON_ID} avatar={:?} url={target_url}",
            avatar_path
        ));
    }

    match dispatch_native_notification(
        app,
        &NativeNotificationPayload {
            id: &id,
            title,
            body,
            target_url: &target_url,
            avatar_path: avatar_path.as_deref(),
            sender_name: Some(title),
            conversation_id: Some("test-notification"),
        },
    ) {
        Ok(()) => {
            append_app_log(&format!(
                "Manual test notification submitted id={id} title=\"{title}\" url={target_url}"
            ));
        }
        Err(err) => {
            append_app_log(&format!(
                "Manual test notification failed id={id}: {err}"
            ));
        }
    }
}

const SSE_CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
// Backend sends `: ping` heartbeats every 25s; 60s read timeout catches stale sockets cleanly.
const SSE_READ_TIMEOUT: Duration = Duration::from_secs(60);
const INITIAL_BACKOFF_SECS: u64 = 1;
const MAX_BACKOFF_SECS: u64 = 15;
const RECENT_ID_CAPACITY: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseFrame {
    pub event: String,
    pub data: String,
}

/// Incremental line-by-line Server-Sent Events parser.
#[derive(Debug, Default)]
pub struct SseParser {
    event_name: Option<String>,
    data_lines: Vec<String>,
}

impl SseParser {
    pub fn new() -> Self {
        Self::default()
    }

    /// Feeds a single raw line (with or without trailing `\r`/`\n`).
    /// Returns `Some(SseFrame)` when a blank line terminates a non-empty event frame.
    pub fn feed_line(&mut self, raw_line: &str) -> Option<SseFrame> {
        let line = raw_line.trim_end_matches(&['\r', '\n'][..]);

        if line.is_empty() {
            if self.data_lines.is_empty() && self.event_name.is_none() {
                return None;
            }
            let event = self
                .event_name
                .take()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "message".to_string());
            let data = self.data_lines.join("\n");
            self.data_lines.clear();
            if data.is_empty() {
                return None;
            }
            return Some(SseFrame { event, data });
        }

        // Ignore SSE comments such as `: ping`.
        if line.starts_with(':') {
            return None;
        }

        let (field, value) = match line.split_once(':') {
            Some((k, v)) => (k, v.strip_prefix(' ').unwrap_or(v)),
            None => (line, ""),
        };

        match field {
            "event" => {
                self.event_name = Some(value.trim().to_string());
            }
            "data" => {
                self.data_lines.push(value.to_string());
            }
            _ => {}
        }

        None
    }
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GroupNotificationEvent {
    #[serde(default)]
    pub id: String,
    #[serde(default, rename = "channelId")]
    pub channel_id: Option<String>,
    #[serde(default)]
    pub message_id: i64,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub reason: String,
    #[serde(default)]
    pub target: String,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub task_title: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub node_id: Option<String>,
    #[serde(default)]
    pub node_name: Option<String>,
    #[serde(default)]
    pub sender_type: Option<String>,
    #[serde(default)]
    pub sender_name: Option<String>,
    #[serde(default)]
    pub sender_avatar_pokemon_id: Option<u32>,
    #[serde(default)]
    pub channel_title: Option<String>,
    #[serde(default)]
    pub created_at: Option<String>,
}

pub fn parse_notification_frame(frame: &SseFrame) -> Option<GroupNotificationEvent> {
    if frame.event != "notification" {
        return None;
    }
    serde_json::from_str::<GroupNotificationEvent>(&frame.data).ok()
}

pub fn format_notification_title(event: &GroupNotificationEvent) -> String {
    let raw = event.title.trim();
    if raw.is_empty() {
        "FRIDAY".to_string()
    } else {
        raw.to_string()
    }
}

pub fn format_notification_body(event: &GroupNotificationEvent) -> String {
    let raw = event.body.trim();
    if raw.is_empty() {
        "有新消息".to_string()
    } else {
        raw.to_string()
    }
}

fn percent_encode_query_value(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        let is_unreserved = matches!(
            byte,
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~'
        );
        if is_unreserved {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// Constructs the deep-link workbench URL (`http://friday.localhost:{port}/?openGroup=1...`)
/// for jumping straight to the group-chat context referenced by a notification.
pub fn build_notification_url(cfg: &DesktopConfig, event: &GroupNotificationEvent) -> String {
    let mut url = format!("{}/?openGroup=1", workbench_url(cfg));

    if let Some(channel_id) = event
        .channel_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        url.push_str("&channelId=");
        url.push_str(&percent_encode_query_value(channel_id));
    }
    if event.message_id > 0 {
        url.push_str(&format!("&messageId={}", event.message_id));
    }
    if let Some(task_id) = event.task_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        url.push_str("&taskId=");
        url.push_str(&percent_encode_query_value(task_id));
    }
    if let Some(session_id) = event
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        url.push_str("&sessionId=");
        url.push_str(&percent_encode_query_value(session_id));
    }
    if let Some(node_id) = event.node_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        url.push_str("&nodeId=");
        url.push_str(&percent_encode_query_value(node_id));
    }

    url
}

#[derive(Debug)]
struct RecentNotificationIds {
    order: VecDeque<String>,
    capacity: usize,
}

impl RecentNotificationIds {
    fn new(capacity: usize) -> Self {
        Self {
            order: VecDeque::with_capacity(capacity),
            capacity,
        }
    }

    /// Returns `true` if `id` is new (or empty) and records it; returns `false` if seen recently.
    fn record_if_new(&mut self, id: &str) -> bool {
        let trimmed = id.trim();
        if trimmed.is_empty() {
            return true;
        }
        if self.order.iter().any(|existing| existing == trimmed) {
            return false;
        }
        if self.order.len() >= self.capacity {
            self.order.pop_front();
        }
        self.order.push_back(trimmed.to_string());
        true
    }
}

fn sleep_interruptible(duration: Duration, shutdown: &AtomicBool) {
    let step = Duration::from_millis(250);
    let mut elapsed = Duration::ZERO;
    while elapsed < duration {
        if shutdown.load(Ordering::Relaxed) {
            return;
        }
        let remaining = duration.saturating_sub(elapsed);
        let chunk = remaining.min(step);
        std::thread::sleep(chunk);
        elapsed += chunk;
    }
}

/// Spawns a single long-lived background thread subscribing to the local backend's
/// `/api/group/notifications/stream` SSE endpoint with exponential backoff reconnect.
pub fn spawn_notification_listener(app: AppHandle<Wry>, shutdown: Arc<AtomicBool>) {
    std::thread::spawn(move || {
        let mut backoff_secs = INITIAL_BACKOFF_SECS;
        let mut recent_ids = RecentNotificationIds::new(RECENT_ID_CAPACITY);

        while !shutdown.load(Ordering::Relaxed) {
            let (is_running, port) = {
                let state = app.state::<AppState>();
                let snapshot = state.last_snapshot.lock().unwrap().clone();
                let cfg = state.config.lock().unwrap().clone();
                (snapshot.is_running(), cfg.port)
            };

            if !is_running {
                backoff_secs = INITIAL_BACKOFF_SECS;
                sleep_interruptible(Duration::from_secs(2), &shutdown);
                continue;
            }

            let url = format!("http://127.0.0.1:{port}/api/group/notifications/stream");
            let token = fs::read_to_string(dispatch_token_path())
                .ok()
                .map(|raw| raw.trim().to_string())
                .filter(|s| !s.is_empty());

            let agent = ureq::AgentBuilder::new()
                .timeout_connect(SSE_CONNECT_TIMEOUT)
                .timeout_read(SSE_READ_TIMEOUT)
                .build();

            let mut req = agent
                .get(&url)
                .set("Accept", "text/event-stream")
                .set("Cache-Control", "no-cache");
            if let Some(ref tok) = token {
                req = req.set("X-Dispatch-Token", tok);
            }

            match req.call() {
                Ok(resp) if resp.status() == 200 => {
                    append_app_log(&format!("Connected to notification SSE stream at {url}"));
                    backoff_secs = INITIAL_BACKOFF_SECS;

                    let mut reader = BufReader::new(resp.into_reader());
                    let mut parser = SseParser::new();
                    let mut line = String::new();

                    loop {
                        if shutdown.load(Ordering::Relaxed) {
                            break;
                        }

                        // Reconnect if port changed or server was stopped.
                        let (still_running, current_port) = {
                            let state = app.state::<AppState>();
                            let snap = state.last_snapshot.lock().unwrap();
                            let cfg = state.config.lock().unwrap();
                            (snap.is_running(), cfg.port)
                        };
                        if !still_running || current_port != port {
                            break;
                        }

                        line.clear();
                        match reader.read_line(&mut line) {
                            Ok(0) => {
                                append_app_log("Notification SSE stream closed by server (EOF)");
                                break;
                            }
                            Ok(_) => {
                                if let Some(frame) = parser.feed_line(&line) {
                                    handle_sse_frame(&app, &frame, &mut recent_ids);
                                }
                            }
                            Err(err) => {
                                append_app_log(&format!(
                                    "Notification SSE stream read interrupted: {err}"
                                ));
                                break;
                            }
                        }
                    }
                }
                Ok(resp) => {
                    append_app_log(&format!(
                        "Notification SSE stream returned unexpected HTTP {}",
                        resp.status()
                    ));
                }
                Err(err) => {
                    append_app_log(&format!(
                        "Notification SSE connection failed (retrying in {backoff_secs}s): {err}"
                    ));
                }
            }

            if shutdown.load(Ordering::Relaxed) {
                break;
            }
            sleep_interruptible(Duration::from_secs(backoff_secs), &shutdown);
            backoff_secs = (backoff_secs * 2).min(MAX_BACKOFF_SECS);
        }

        append_app_log("Notification SSE listener thread stopped cleanly");
    });
}

fn handle_sse_frame(
    app: &AppHandle<Wry>,
    frame: &SseFrame,
    recent_ids: &mut RecentNotificationIds,
) {
    if frame.event == "connected" {
        return;
    }

    let Some(event) = parse_notification_frame(frame) else {
        return;
    };

    if !recent_ids.record_if_new(&event.id) {
        return;
    }

    let (cfg, is_running, resource_dir) = {
        let state = app.state::<AppState>();
        let cfg = state.config.lock().unwrap().clone();
        let running = state.last_snapshot.lock().unwrap().is_running();
        (cfg, running, state.resource_dir.clone())
    };

    if !is_running {
        return;
    }

    let target_url = build_notification_url(&cfg, &event);
    {
        let state = app.state::<AppState>();
        *state.last_notification_url.lock().unwrap() = Some(target_url.clone());
    }

    if cfg.mute_notifications {
        append_app_log(&format!(
            "Muted native notification id={} messageId={} (muteNotifications=true)",
            event.id, event.message_id
        ));
        return;
    }

    let title = format_notification_title(&event);
    let body = format_notification_body(&event);
    let avatar_path = event
        .sender_avatar_pokemon_id
        .and_then(|pokemon_id| resolve_pokemon_avatar_path(pokemon_id, &resource_dir, &cfg));
    let sender_name = event
        .sender_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let conversation_id = event
        .channel_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if let Err(err) = dispatch_native_notification(
        app,
        &NativeNotificationPayload {
            id: &event.id,
            title: &title,
            body: &body,
            target_url: &target_url,
            avatar_path: avatar_path.as_deref(),
            sender_name,
            conversation_id,
        },
    ) {
        append_app_log(&format!(
            "Failed to show native notification id={}: {err}",
            event.id
        ));
    } else {
        append_app_log(&format!(
            "Submitted native notification id={} title=\"{}\" pokemonId={:?} avatar={:?} url={}",
            event.id, title, event.sender_avatar_pokemon_id, avatar_path, target_url
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sse_parser_ignores_heartbeats_and_parses_notification_event() {
        let mut parser = SseParser::new();

        assert_eq!(parser.feed_line(": ping\n"), None);
        assert_eq!(parser.feed_line("\n"), None);

        assert_eq!(parser.feed_line("event: connected\r\n"), None);
        assert_eq!(
            parser.feed_line("data: {\"connectedAt\":\"2026-12-04T00:00:00Z\",\"unreadCount\":0}\r\n"),
            None
        );
        let connected = parser
            .feed_line("\r\n")
            .expect("blank line emits connected frame");
        assert_eq!(connected.event, "connected");
        assert!(parse_notification_frame(&connected).is_none());

        assert_eq!(parser.feed_line("event: notification\n"), None);
        assert_eq!(
            parser.feed_line(
                "data: {\"id\":\"notif-1\",\"channelId\":\"project:local:friday-desktop\",\"messageId\":42,\"title\":\"星期五 · 工作群提醒\",\"body\":\"需要您确认发布\",\"reason\":\"owner_mention\",\"target\":\"desktop\",\"taskId\":\"friday-desktop\",\"sessionId\":\"sess-9\",\"nodeId\":\"local\"}\n"
            ),
            None
        );
        let frame = parser
            .feed_line("\n")
            .expect("blank line emits notification frame");
        assert_eq!(frame.event, "notification");

        let parsed = parse_notification_frame(&frame).expect("valid notification JSON");
        assert_eq!(parsed.id, "notif-1");
        assert_eq!(
            parsed.channel_id.as_deref(),
            Some("project:local:friday-desktop")
        );
        assert_eq!(parsed.message_id, 42);
        assert_eq!(parsed.title, "星期五 · 工作群提醒");
        assert_eq!(parsed.body, "需要您确认发布");
        assert_eq!(parsed.task_id.as_deref(), Some("friday-desktop"));
        assert_eq!(parsed.session_id.as_deref(), Some("sess-9"));
        assert_eq!(parsed.node_id.as_deref(), Some("local"));
        assert_eq!(parsed.sender_avatar_pokemon_id, None);
        assert_eq!(parsed.channel_title, None);

        // Plan C payload with senderAvatarPokemonId & channelTitle
        assert_eq!(parser.feed_line("event: notification\n"), None);
        assert_eq!(
            parser.feed_line(
                "data: {\"id\":\"notif-c\",\"channelId\":\"project:uuid-1\",\"messageId\":99,\"title\":\"Agent 任务管理系统\",\"body\":\"代欧奇希斯 @了你\",\"senderName\":\"代欧奇希斯\",\"senderAvatarPokemonId\":386,\"channelTitle\":\"Agent 任务管理系统\"}\n"
            ),
            None
        );
        let plan_c_frame = parser.feed_line("\n").expect("plan c notification frame");
        let parsed_c = parse_notification_frame(&plan_c_frame).expect("valid plan c JSON");
        assert_eq!(parsed_c.title, "Agent 任务管理系统");
        assert_eq!(parsed_c.body, "代欧奇希斯 @了你");
        assert_eq!(parsed_c.sender_name.as_deref(), Some("代欧奇希斯"));
        assert_eq!(parsed_c.sender_avatar_pokemon_id, Some(386));
        assert_eq!(
            parsed_c.channel_title.as_deref(),
            Some("Agent 任务管理系统")
        );
    }

    #[test]
    fn sse_parser_supports_multiline_data_and_skips_invalid_json() {
        let mut parser = SseParser::new();
        assert_eq!(parser.feed_line("event: notification\n"), None);
        assert_eq!(parser.feed_line("data: {\"id\":\"n2\",\n"), None);
        assert_eq!(
            parser.feed_line("data: \"messageId\":7,\"title\":\"异常提醒\",\"body\":\"构建失败\"}\n"),
            None
        );
        let frame = parser.feed_line("\n").expect("multiline frame");
        let parsed = parse_notification_frame(&frame).expect("valid multiline json");
        assert_eq!(parsed.id, "n2");
        assert_eq!(parsed.message_id, 7);

        let bad_frame = SseFrame {
            event: "notification".to_string(),
            data: "{not-json".to_string(),
        };
        assert!(parse_notification_frame(&bad_frame).is_none());
    }

    #[test]
    fn notification_title_and_body_formatting() {
        let ev = GroupNotificationEvent {
            id: "1".to_string(),
            channel_id: None,
            message_id: 1,
            title: "  阿尔宙斯  ".to_string(),
            body: "  发来一条私聊  ".to_string(),
            reason: "dm".to_string(),
            target: "desktop".to_string(),
            task_id: None,
            task_title: None,
            session_id: None,
            provider: None,
            node_id: None,
            node_name: None,
            sender_type: Some("owner".to_string()),
            sender_name: Some("阿尔宙斯".to_string()),
            sender_avatar_pokemon_id: Some(493),
            channel_title: Some("阿尔宙斯".to_string()),
            created_at: None,
        };
        // Plan C: never prepend "FRIDAY · "; pass trimmed title and body directly.
        assert_eq!(format_notification_title(&ev), "阿尔宙斯");
        assert_eq!(format_notification_body(&ev), "发来一条私聊");

        let group_ev = GroupNotificationEvent {
            title: "Agent 任务管理系统".to_string(),
            body: "   ".to_string(),
            ..ev.clone()
        };
        assert_eq!(format_notification_title(&group_ev), "Agent 任务管理系统");
        assert_eq!(format_notification_body(&group_ev), "有新消息");

        let empty_title = GroupNotificationEvent {
            title: "  ".to_string(),
            ..ev
        };
        assert_eq!(format_notification_title(&empty_title), "FRIDAY");
    }

    #[test]
    fn build_notification_url_constructs_clean_deeplinks() {
        let cfg = DesktopConfig {
            host: "127.0.0.1".to_string(),
            port: 3001,
            ..DesktopConfig::default()
        };

        let minimal = GroupNotificationEvent {
            id: "n1".to_string(),
            channel_id: None,
            message_id: 0,
            title: String::new(),
            body: String::new(),
            reason: String::new(),
            target: "desktop".to_string(),
            task_id: None,
            task_title: None,
            session_id: None,
            provider: None,
            node_id: None,
            node_name: None,
            sender_type: None,
            sender_name: None,
            sender_avatar_pokemon_id: None,
            channel_title: None,
            created_at: None,
        };
        assert_eq!(
            build_notification_url(&cfg, &minimal),
            "http://friday.localhost:3001/?openGroup=1"
        );

        let full = GroupNotificationEvent {
            channel_id: Some("project:local:task-management".to_string()),
            message_id: 99,
            task_id: Some("task management/v1".to_string()),
            session_id: Some("abc-123".to_string()),
            node_id: Some("win-node".to_string()),
            ..minimal
        };
        assert_eq!(
            build_notification_url(&cfg, &full),
            "http://friday.localhost:3001/?openGroup=1&channelId=project%3Alocal%3Atask-management&messageId=99&taskId=task%20management%2Fv1&sessionId=abc-123&nodeId=win-node"
        );

        let custom_cfg = DesktopConfig {
            host: "192.0.2.10".to_string(),
            port: 3019,
            ..DesktopConfig::default()
        };
        assert_eq!(
            build_notification_url(&custom_cfg, &full),
            "http://192.0.2.10:3019/?openGroup=1&channelId=project%3Alocal%3Atask-management&messageId=99&taskId=task%20management%2Fv1&sessionId=abc-123&nodeId=win-node"
        );
    }

    #[test]
    fn parse_notification_click_url_extracts_port_channel_and_message() {
        let parsed = parse_notification_click_url(
            "http://friday.localhost:3001/?openGroup=1&channelId=project%3Alocal%3Atask-management&messageId=1400&taskId=friday-desktop",
            3099,
        );
        assert_eq!(
            parsed,
            NotificationClickTarget {
                port: 3001,
                channel_id: Some("project:local:task-management".to_string()),
                message_id: Some(1400),
            }
        );

        let dm_parsed = parse_notification_click_url(
            "http://127.0.0.1:3019/?openGroup=1&channelId=dm%3Aagent%3Alocal%3Adev-4#bottom",
            3001,
        );
        assert_eq!(
            dm_parsed,
            NotificationClickTarget {
                port: 3019,
                channel_id: Some("dm:agent:local:dev-4".to_string()),
                message_id: None,
            }
        );

        let fallback = parse_notification_click_url("http://friday.localhost/?openGroup=1", 3001);
        assert_eq!(
            fallback,
            NotificationClickTarget {
                port: 3001,
                channel_id: None,
                message_id: None,
            }
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_browser_focus_scripts_cover_all_supported_browsers() {
        assert_eq!(
            MACOS_BROWSER_ORDER,
            [
                "Google Chrome",
                "Arc",
                "Safari",
                "Microsoft Edge",
                "Brave Browser"
            ]
        );
        for browser in MACOS_BROWSER_ORDER {
            let script = build_single_browser_focus_script(browser, 3001);
            assert!(script.contains("friday.localhost:3001"));
            assert!(script.contains("127.0.0.1:3001"));
            assert!(script.contains("localhost:3001"));
            assert!(
                script.contains(&format!("tell application \"{browser}\"")),
                "missing literal tell block for {browser}"
            );
        }
        assert!(build_single_browser_focus_script("Google Chrome", 3001)
            .contains("set active tab index of w to tabIdx"));
        assert!(build_single_browser_focus_script("Safari", 3001)
            .contains("set current tab of w to t"));
        assert!(build_single_browser_focus_script("Arc", 3001).contains("tell t to select"));
    }

    #[test]
    fn recent_notification_ids_deduplicates_with_bounded_capacity() {
        let mut recent = RecentNotificationIds::new(2);
        assert!(recent.record_if_new("a"));
        assert!(!recent.record_if_new("a"));
        assert!(recent.record_if_new("b"));
        assert!(recent.record_if_new("c"));
        // "a" evicted after capacity=2
        assert!(recent.record_if_new("a"));
        // empty ids are never suppressed
        assert!(recent.record_if_new(""));
        assert!(recent.record_if_new("  "));
    }

    #[test]
    fn build_test_notification_url_targets_group_chat() {
        let cfg = DesktopConfig {
            host: "127.0.0.1".to_string(),
            port: 3001,
            ..DesktopConfig::default()
        };
        assert_eq!(
            build_test_notification_url(&cfg),
            "http://friday.localhost:3001/?openGroup=1&testNotification=1"
        );
    }

    /// Minimal valid 1x1 RGBA PNG (67 bytes) for isolated unit tests.
    fn minimal_valid_png() -> Vec<u8> {
        vec![
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, // PNG signature
            0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52, // IHDR length + type
            0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, // 1x1
            0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4, 0x89, // 8-bit RGBA + CRC
            0x00, 0x00, 0x00, 0x0B, 0x49, 0x44, 0x41, 0x54, // IDAT
            0x78, 0x9C, 0x63, 0x60, 0x00, 0x02, 0x00, 0x00, 0x05, 0x00, 0x01,
            0xE2, 0x26, 0x05, 0x9B, // IDAT CRC
            0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, // IEND
            0xAE, 0x42, 0x60, 0x82,
        ]
    }

    fn make_temp_test_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "friday-notif-test-{tag}-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        fs::create_dir_all(&dir).expect("create temp test dir");
        dir
    }

    #[test]
    fn resolve_pokemon_avatar_prefers_local_bundle_and_dev_paths() {
        let root = make_temp_test_dir("local");
        let dev_dir = root.join("dev");
        let resource_dir = root.join("res");
        let cache_dir = root.join("cache");

        // 1) Bundled `runtime/app/dist/avatars/pokemon/493.png`
        let bundled_dist = resource_dir.join("runtime/app/dist/avatars/pokemon/493.png");
        fs::create_dir_all(bundled_dist.parent().unwrap()).unwrap();
        fs::write(&bundled_dist, minimal_valid_png()).unwrap();

        let cfg = DesktopConfig {
            port: 0,
            ..DesktopConfig::default()
        };
        assert_eq!(
            resolve_pokemon_avatar_path_with_cache(493, &resource_dir, &cfg, &cache_dir),
            Some(bundled_dist.clone())
        );

        // 2) Bundled `runtime/public/avatars/pokemon/386.png`
        let bundled_pub = resource_dir.join("runtime/public/avatars/pokemon/386.png");
        fs::create_dir_all(bundled_pub.parent().unwrap()).unwrap();
        fs::write(&bundled_pub, minimal_valid_png()).unwrap();
        assert_eq!(
            resolve_pokemon_avatar_path_with_cache(386, &resource_dir, &cfg, &cache_dir),
            Some(bundled_pub)
        );

        // 3) Dev `public/avatars/pokemon/493.png` takes priority when configured
        let dev_png = dev_dir.join("public/avatars/pokemon/493.png");
        fs::create_dir_all(dev_png.parent().unwrap()).unwrap();
        fs::write(&dev_png, minimal_valid_png()).unwrap();
        let dev_cfg = DesktopConfig {
            port: 0,
            dev_mode: true,
            dev_source_dir: Some(dev_dir.to_string_lossy().into_owned()),
            ..DesktopConfig::default()
        };
        assert_eq!(
            resolve_pokemon_avatar_path_with_cache(493, &resource_dir, &dev_cfg, &cache_dir),
            Some(dev_png)
        );

        // 4) Invalid pokemon IDs (0 or out of bounds) are rejected cleanly.
        assert_eq!(
            resolve_pokemon_avatar_path_with_cache(0, &resource_dir, &dev_cfg, &cache_dir),
            None
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_pokemon_avatar_falls_back_to_http_and_caches_locally() {
        use std::io::Write;
        use std::net::TcpListener;

        let root = make_temp_test_dir("http");
        let resource_dir = root.join("empty-res");
        let cache_dir = root.join("cache");
        fs::create_dir_all(&resource_dir).unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().unwrap().port();
        let png_bytes = minimal_valid_png();
        let png_for_server = png_bytes.clone();

        let server_thread = std::thread::spawn(move || {
            // Serve 2 requests: 1 valid PNG (/avatars/pokemon/25.png) + 1 404 (/avatars/pokemon/999.png)
            for _ in 0..2 {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut req_buf = [0u8; 512];
                let n = stream.read(&mut req_buf).unwrap_or(0);
                let req_text = String::from_utf8_lossy(&req_buf[..n]);
                if req_text.starts_with("GET /avatars/pokemon/25.png ") {
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        png_for_server.len()
                    );
                    let _ = stream.write_all(header.as_bytes());
                    let _ = stream.write_all(&png_for_server);
                } else {
                    let body = b"not found";
                    let header = format!(
                        "HTTP/1.1 404 Not Found\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(header.as_bytes());
                    let _ = stream.write_all(body);
                }
            }
        });

        let cfg = DesktopConfig {
            port,
            ..DesktopConfig::default()
        };

        // First call fetches over HTTP and persists to cache_dir/25.png
        let fetched = resolve_pokemon_avatar_path_with_cache(25, &resource_dir, &cfg, &cache_dir)
            .expect("HTTP fallback should download and cache PNG");
        assert_eq!(fetched, cache_dir.join("25.png"));
        assert_eq!(fs::read(&fetched).unwrap(), png_bytes);

        // 404 gracefully returns None and creates no broken cache file
        assert_eq!(
            resolve_pokemon_avatar_path_with_cache(999, &resource_dir, &cfg, &cache_dir),
            None
        );
        assert!(!cache_dir.join("999.png").exists());

        server_thread.join().unwrap();

        // After HTTP server is gone, second call hits cache directly with zero network dependency
        let cached = resolve_pokemon_avatar_path_with_cache(25, &resource_dir, &cfg, &cache_dir)
            .expect("second call should reuse cached PNG");
        assert_eq!(cached, cache_dir.join("25.png"));

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn mac_coregraphics_renders_crisp_224x224_avatar_png() {
        let root = make_temp_test_dir("cg");
        let src = root.join("src.png");
        let dst = root.join("out.png");
        fs::write(&src, minimal_valid_png()).unwrap();

        assert_eq!(mac_native::render_avatar_png_for_test(&src, &dst), 0);
        let out_bytes = fs::read(&dst).expect("rendered output png");
        assert!(is_valid_png_bytes(&out_bytes));
        // PNG IHDR width is bytes 16..20, height is bytes 20..24 (big-endian u32)
        let width = u32::from_be_bytes([out_bytes[16], out_bytes[17], out_bytes[18], out_bytes[19]]);
        let height = u32::from_be_bytes([out_bytes[20], out_bytes[21], out_bytes[22], out_bytes[23]]);
        assert_eq!(width, 224);
        assert_eq!(height, 224);
        // Source file must remain completely untouched (never moved/deleted).
        assert!(src.is_file());

        // Also verify against real 79x79 Deoxys sprite (`public/avatars/pokemon/386.png`) when present in repo.
        let real_386 = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../public/avatars/pokemon/386.png");
        if real_386.is_file() {
            let dst_386 = root.join("out-386.png");
            assert_eq!(mac_native::render_avatar_png_for_test(&real_386, &dst_386), 0);
            let bytes_386 = fs::read(&dst_386).expect("rendered 386 png");
            assert!(is_valid_png_bytes(&bytes_386));
            let w386 = u32::from_be_bytes([bytes_386[16], bytes_386[17], bytes_386[18], bytes_386[19]]);
            let h386 = u32::from_be_bytes([bytes_386[20], bytes_386[21], bytes_386[22], bytes_386[23]]);
            assert_eq!(w386, 224);
            assert_eq!(h386, 224);
            assert!(real_386.is_file());
        }

        // Corrupt/non-PNG input must fail safely without crashing or creating output.
        let bad_src = root.join("bad.png");
        let bad_dst = root.join("bad-out.png");
        fs::write(&bad_src, b"not a png image at all").unwrap();
        assert_eq!(mac_native::render_avatar_png_for_test(&bad_src, &bad_dst), -1);
        assert!(!bad_dst.exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn mac_native_notifications_degrade_safely_outside_app_bundle() {
        // Under `cargo test`, there is no `.app` bundle; init and send must degrade safely without crashing.
        assert_eq!(mac_native::raw_init_for_test(), 0);
        let err = mac_native::send(
            "test-id",
            "阿尔宙斯",
            "发来一条测试提醒",
            "http://friday.localhost:3001/?openGroup=1",
            None,
            Some("阿尔宙斯"),
            Some("test-notification"),
        )
        .expect_err("non-bundle process should return safe error instead of crashing");
        assert!(err.contains(".app bundle"));
    }
}
