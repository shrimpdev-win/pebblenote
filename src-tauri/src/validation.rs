//! Opt-in native validation only: isolated data, paused capture and observations.
//! Not compiled or registered in production builds. All product IPC remains real.
pub mod search_trace;
pub mod bare_flyout;

use std::path::PathBuf;
use std::sync::{LazyLock, Mutex, OnceLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use serde_json::{Value, json};
use tauri::{AppHandle, Manager};
use crate::error::{AppError, AppResult};
pub mod restore_fault;
mod foreground_grant;

static START: OnceLock<Instant> = OnceLock::new();
static ROOT: OnceLock<PathBuf> = OnceLock::new();
static TRACE: LazyLock<Mutex<Vec<Value>>> = LazyLock::new(Default::default);

#[link(name = "kernel32")]
unsafe extern "system" {
    fn QueryPerformanceCounter(value: *mut i64) -> i32;
    fn QueryPerformanceFrequency(value: *mut i64) -> i32;
}

pub fn initialize() -> AppResult<()> {
    START.get_or_init(Instant::now);
    let root = PathBuf::from(std::env::var_os("PEBBLENOTE_VALIDATION_ROOT")
        .ok_or_else(|| AppError::Other("validation root is required".into()))?);
    if !root.is_absolute() || std::fs::read_to_string(root.join(".pebblenote-validation"))?
        != "PebbleNote native validation\n" {
        return Err(AppError::Other("invalid validation profile marker".into()));
    }
    let root = root.canonicalize()?;
    for (key, child) in [("APPDATA", "appdata"), ("WEBVIEW2_USER_DATA_FOLDER", "webview")] {
        let actual = PathBuf::from(std::env::var_os(key).ok_or_else(|| AppError::Other(format!("{key} is required")))?).canonicalize()?;
        if actual != root.join(child).canonicalize()? {
            return Err(AppError::Other(format!("{key} is outside the isolated validation profile")));
        }
    }
    foreground_grant::initialize()?;
    ROOT.set(root).map_err(|_| AppError::Other("validation already initialized".into()))?;
    bare_flyout::initialize()?;
    record("process_entry", json!({}));
    Ok(())
}

pub fn prepare(app: &AppHandle, pool: &crate::db::Pool) -> AppResult<()> {
    if app.config().identifier != "com.pebblenote.validation" {
        return Err(AppError::Other("native validation requires the separate validation app identifier".into()));
    }
    let conn = pool.get()?;
    crate::db::settings::set(&conn, "autostart", &false)?;
    for (key, value) in [("shortcut.flyout", "Ctrl+Alt+Shift+F8"),
        ("shortcut.newNote", "Ctrl+Alt+Shift+F9"), ("shortcut.toggleNotes", "Ctrl+Alt+Shift+F10")] {
        if crate::db::settings::get::<String>(&conn, key)?.is_none() {
            crate::db::settings::set(&conn, key, &value)?;
        }
    }
    Ok(())
}

pub fn record(event: &str, details: Value) {
    let (mut ticks, mut frequency) = (0_i64, 0_i64);
    unsafe { QueryPerformanceCounter(&mut ticks); QueryPerformanceFrequency(&mut frequency); }
    let mut trace = TRACE.lock().unwrap_or_else(|p| p.into_inner());
    if trace.len() < 10_000 {
        trace.push(json!({"event":event, "monotonicNs":START.get_or_init(Instant::now).elapsed().as_nanos() as u64,
            "epochMs":SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64,
            "qpcTicks":ticks,"qpcFrequency":frequency,"details":details}));
    }
}

/// Native keyboard regressions must never replace the user's system clipboard.
/// Real clipboard integration needs a separate session and a production build.
pub fn deny_clipboard_write() -> AppResult<()> {
    record("clipboard_write_blocked", json!({}));
    Err(AppError::Other("System clipboard writes are disabled in the isolated validation build".into()))
}

#[tauri::command]
pub async fn validation_control(app: AppHandle, action: String, marker: Option<String>) -> AppResult<Value> {
    if ROOT.get().is_none() { return Err(AppError::Other("not an isolated validation instance".into())); }
    match action.as_str() {
        "status" => {
            let state = app.state::<crate::state::AppState>();
            let windows: Vec<_> = app.webview_windows().into_iter().map(|(label, window)|
                json!({"label":label,"visible":window.is_visible().unwrap_or(false),"hwnd":window.hwnd().ok().map(|h| h.0 as usize),
                    "scaleFactor":window.scale_factor().ok(),"innerSize":window.inner_size().ok(),"outerSize":window.outer_size().ok(),
                    "outerPosition":window.outer_position().ok()})).collect();
            Ok(json!({"pid":std::process::id(),"dataDir":state.paths.root,"profileRoot":std::env::var("PEBBLENOTE_VALIDATION_ROOT").ok(),
                "webviewDir":std::env::var("WEBVIEW2_USER_DATA_FOLDER").ok(),"capturePaused":state.is_capture_paused(),
                "windowLabels":windows.iter().filter_map(|w|w["label"].as_str()).collect::<Vec<_>>(),"windows":windows}))
        }
        "trace" => Ok(json!(TRACE.lock().unwrap_or_else(|p| p.into_inner()).clone())),
        "grant_owned_sentinel_foreground" => foreground_grant::grant(&app).await,
        "mark" => { record("runner_mark", json!({"marker":marker})); Ok(json!(true)) }
        "arm_restore_interruption" => restore_fault::arm(&app, marker.as_deref()
            .ok_or_else(|| AppError::Other("restore interruption request is required".into()))?),
        "show_flyout" => { crate::flyout::show(&app); Ok(json!(true)) }
        "identify" => {
            let prefix = format!("PebbleNote Validation [{}]", std::process::id());
            if let Some(tray) = app.tray_by_id("main") { tray.set_tooltip(Some(&prefix))?; }
            for (label, window) in app.webview_windows() { window.set_title(&format!("{prefix} {label}"))?; }
            Ok(json!(prefix))
        }
        "popup_tray" => { crate::tray::validation_popup(&app, marker.as_deref().unwrap_or("flyout"))?; Ok(json!(true)) }
        "position" => {
            let (label, x, y): (String, i32, i32) = serde_json::from_str(marker.as_deref()
                .ok_or_else(|| AppError::Other("position requires [label,x,y]".into()))?)?;
            let window = app.get_webview_window(&label)
                .ok_or_else(|| AppError::Other("validation window not found".into()))?;
            window.set_position(tauri::PhysicalPosition::new(x, y))?;
            Ok(json!(window.outer_position()?))
        }
        "quit" => { crate::lifecycle::quit(&app); Ok(json!(true)) }
        _ => Err(AppError::Other("unknown validation action".into())),
    }
}
