//! Validation-only permission return to the launcher-owned sentinel.
//! No IPC-supplied PID/HWND, activation, input, clipboard, or global setting change.
use std::sync::OnceLock;

use serde_json::{Value, json};
use tauri::{AppHandle, Manager};
use windows::Win32::{
    Foundation::HWND,
    System::Threading::GetCurrentThreadId,
    UI::{
        Input::KeyboardAndMouse::IsWindowEnabled,
        WindowsAndMessaging::{AllowSetForegroundWindow, GetForegroundWindow, GetGUIThreadInfo, GetWindowThreadProcessId, GUITHREADINFO, IsWindow, IsWindowVisible},
    },
};
use crate::error::{AppError, AppResult};

const PID_ENV: &str = "PEBBLENOTE_VALIDATION_SENTINEL_PID";
const HWND_ENV: &str = "PEBBLENOTE_VALIDATION_SENTINEL_HWND";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Sentinel { pid: u32, hwnd: usize }

static SENTINEL: OnceLock<Option<Sentinel>> = OnceLock::new();

fn parse(pid: Option<&str>, hwnd: Option<&str>, own_pid: u32) -> AppResult<Option<Sentinel>> {
    match (pid, hwnd) {
        (None, None) => Ok(None),
        (Some(pid), Some(hwnd)) => {
            let pid = pid.parse::<u32>().map_err(|_| AppError::Other("invalid owned sentinel PID".into()))?;
            let hwnd = hwnd.parse::<usize>().map_err(|_| AppError::Other("invalid owned sentinel HWND".into()))?;
            // u32::MAX is ASFW_ANY, which this diagnostic must never grant.
            if pid == 0 || pid == u32::MAX || pid == own_pid || hwnd == 0 {
                return Err(AppError::Other("owned sentinel must be a distinct exact PID/HWND pair".into()));
            }
            Ok(Some(Sentinel { pid, hwnd }))
        }
        _ => Err(AppError::Other("owned sentinel requires both launch-time PID and HWND".into())),
    }
}

pub fn initialize() -> AppResult<()> {
    let pid = std::env::var(PID_ENV).ok();
    let hwnd = std::env::var(HWND_ENV).ok();
    let sentinel = parse(pid.as_deref(), hwnd.as_deref(), std::process::id())?;
    SENTINEL.set(sentinel).map_err(|_| AppError::Other("sentinel grant already initialized".into()))
}

fn live_sentinel(sentinel: Sentinel) -> bool {
    let hwnd = HWND(sentinel.hwnd as *mut std::ffi::c_void);
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    pid == sentinel.pid && unsafe { IsWindow(Some(hwnd)) }.as_bool()
        && unsafe { IsWindowVisible(hwnd) }.as_bool() && unsafe { IsWindowEnabled(hwnd) }.as_bool()
}

fn owned_gui_info(thread: u32) -> Value {
    let mut info = GUITHREADINFO { cbSize: std::mem::size_of::<GUITHREADINFO>() as u32, ..Default::default() };
    let result = unsafe { GetGUIThreadInfo(thread, &mut info) };
    let available = result.is_ok().then_some(&info);
    json!({"succeeded":result.is_ok(),"errorCode":result.as_ref().err().map(|error|error.code().0),
        "flags":available.map(|info|info.flags.0),"activeHwnd":available.map(|info|info.hwndActive.0 as usize),
        "focusHwnd":available.map(|info|info.hwndFocus.0 as usize),
        "menuOwnerHwnd":available.map(|info|info.hwndMenuOwner.0 as usize),"captureHwnd":available.map(|info|info.hwndCapture.0 as usize)})
}

fn grant_on_ui(sentinel: Sentinel, owned_hwnds: &[usize], caller_thread: u32) -> AppResult<Value> {
    let foreground = unsafe { GetForegroundWindow() };
    let mut foreground_pid = 0;
    let foreground_thread = unsafe { GetWindowThreadProcessId(foreground, Some(&mut foreground_pid)) };
    let ui_thread = unsafe { GetCurrentThreadId() };
    let owned_foreground = foreground_pid == std::process::id() && owned_hwnds.contains(&(foreground.0 as usize));
    let gui = (owned_foreground && foreground_thread != 0).then(|| owned_gui_info(foreground_thread));
    let sentinel_live = live_sentinel(sentinel);
    super::record("owned_sentinel_foreground_grant_attempt", json!({
        "callerThread":caller_thread,"uiThread":ui_thread,"foregroundThread":foreground_thread,
        "foregroundHwnd":foreground.0 as usize,"foregroundPid":foreground_pid,
        "ownedForeground":owned_foreground,"sentinelLive":sentinel_live,"ownedGui":gui,
    }));
    if !sentinel_live { return Err(AppError::Other("configured owned sentinel is no longer live/visible/enabled".into())); }
    if !owned_foreground || foreground_thread != ui_thread {
        return Err(AppError::Other("return grant requires actual foreground on an owned validation window".into()));
    }
    // The caller already collected HWNDs. This UI closure uses native queries only
    // and never reenters Tauri's window registry or dispatcher.
    if unsafe { GetForegroundWindow() } != foreground || !live_sentinel(sentinel) {
        return Err(AppError::Other("owned foreground changed before return grant".into()));
    }
    let result = unsafe { AllowSetForegroundWindow(sentinel.pid) };
    let unchanged = unsafe { GetForegroundWindow() } == foreground && live_sentinel(sentinel);
    let receipt = json!({"sentinelPid":sentinel.pid,"sentinelHwnd":sentinel.hwnd,
        "foregroundHwnd":foreground.0 as usize,"foregroundPid":foreground_pid,
        "callerThread":caller_thread,"uiThread":ui_thread,"foregroundThread":foreground_thread,"ownedGui":gui,
        "succeeded":result.is_ok(),"identitiesUnchanged":unchanged,
        "errorCode":result.as_ref().err().map(|error|error.code().0),"activated":false});
    super::record("owned_sentinel_foreground_grant", receipt.clone());
    result.map_err(|error| AppError::Other(format!("owned sentinel return grant: {error}")))?;
    if !unchanged { return Err(AppError::Other("owned foreground changed while granting return permission".into())); }
    Ok(receipt)
}

pub async fn grant(app: &AppHandle) -> AppResult<Value> {
    let sentinel = SENTINEL.get().copied().flatten()
        .ok_or_else(|| AppError::Other("no launcher-owned sentinel was configured".into()))?;
    let caller_thread = unsafe { GetCurrentThreadId() };
    let owned_hwnds: Vec<_> = app.webview_windows().values().filter_map(|window| window.hwnd().ok().map(|hwnd| hwnd.0 as usize)).collect();
    let (tx, mut rx) = tauri::async_runtime::channel(1);
    app.run_on_main_thread(move || {
        let _ = tx.try_send(grant_on_ui(sentinel, &owned_hwnds, caller_thread));
    })?;
    rx.recv().await.ok_or_else(|| AppError::Other("owned sentinel return grant dispatch ended without a result".into()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn absent_pair_keeps_other_validation_profiles_unchanged() {
        assert_eq!(parse(None, None, 10).unwrap(), None);
        assert_eq!(parse(Some("20"), Some("30"), 10).unwrap(), Some(Sentinel { pid: 20, hwnd: 30 }));
    }

    #[test]
    fn rejects_partial_zero_own_and_wildcard_grants() {
        for (pid, hwnd) in [(Some("20"), None), (None, Some("30")), (Some("0"), Some("30")),
            (Some("10"), Some("30")), (Some("4294967295"), Some("30")),
            (Some("20"), Some("0")), (Some("invalid"), Some("30")), (Some("20"), Some("-1"))] {
            assert!(parse(pid, hwnd, 10).is_err());
        }
    }
}
