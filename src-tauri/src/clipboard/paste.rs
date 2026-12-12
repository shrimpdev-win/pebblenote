use std::cell::RefCell;
use std::sync::{Mutex, mpsc};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};
use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND};
use windows::Win32::Security::{
    GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TOKEN_MANDATORY_LABEL, TOKEN_QUERY, TokenIntegrityLevel,
};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION};
use windows::Win32::System::SystemInformation::GetTickCount64;
use windows::Win32::UI::Accessibility::{HWINEVENTHOOK, SetWinEventHook, UnhookWinEvent};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBD_EVENT_FLAGS, KEYBDINPUT, KEYEVENTF_KEYUP, SendInput, VIRTUAL_KEY,
    VK_CONTROL, VK_LCONTROL, VK_LMENU, VK_LSHIFT, VK_LWIN, VK_MENU, VK_RCONTROL, VK_RMENU, VK_RSHIFT, VK_RWIN, VK_SHIFT, VK_V,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EVENT_SYSTEM_FOREGROUND, GA_ROOT, GetAncestor, GetClassNameW, GetForegroundWindow, GetWindowThreadProcessId,
    IsWindow, IsWindowVisible, SetForegroundWindow, WINEVENT_OUTOFCONTEXT,
};

use crate::error::{AppError, AppResult};
use crate::state::AppState;

/// Gives the target window time to become active before keystrokes arrive.
const FOCUS_SETTLE: Duration = Duration::from_millis(60);
/// How long to wait for the target to actually become the foreground window.
const ACTIVATE_TIMEOUT: Duration = Duration::from_millis(250);

/// Shell surfaces that are never a sensible paste target (taskbar, tray overflow, desktop, Start).
const SHELL_CLASSES: &[&str] = &[
    "Shell_TrayWnd",
    "Shell_SecondaryTrayWnd",
    "NotifyIconOverflowWindow",
    "TopLevelWindowForOverflowXamlIsland",
    "XamlExplorerHostIslandWindow",
    "Windows.UI.Core.CoreWindow",
    "Progman",
    "WorkerW",
];

/// Unassigned virtual key, pressed while Alt/Win are released so the target does not open
/// its menu bar (Alt tap) or the Start menu (Win tap).
const VK_MASK: VIRTUAL_KEY = VIRTUAL_KEY(0xE8);

const SECURITY_MANDATORY_MEDIUM_RID: u32 = 0x2000;
const SECURITY_MANDATORY_HIGH_RID: u32 = 0x3000;

struct ForegroundTracking {
    app: AppHandle,
    hook: HWINEVENTHOOK,
}

thread_local! {
    // OUTOFCONTEXT callbacks and UnhookWinEvent belong to the registering thread.
    // Reuse Tauri's UI message pump; no polling or worker awaiting UI dispatch.
    static FOREGROUND_TRACKING: RefCell<Option<ForegroundTracking>> = const { RefCell::new(None) };
}

#[derive(Clone, Copy)]
struct Observation {
    serial: u64,
    at: u64,
}

#[derive(Default)]
struct TargetOrder {
    next: u64,
    applied: Option<Observation>,
}

impl TargetOrder {
    fn reserve(&mut self, at: u64) -> Observation {
        self.next += 1;
        Observation { serial: self.next, at }
    }

    fn accept(&mut self, observation: Observation) -> bool {
        if self.applied.is_some_and(|previous| observation.serial < previous.serial || observation.at < previous.at) {
            return false;
        }
        self.applied = Some(observation);
        true
    }
}

static TARGET_ORDER: Mutex<TargetOrder> = Mutex::new(TargetOrder { next: 0, applied: None });

/// WinEvent time is the low 32 bits of system uptime. Expand against current
/// uptime so wraparound does not make a newly focused window appear older.
fn event_uptime(now: u64, event_time: u32) -> u64 {
    now.saturating_sub(u64::from((now as u32).wrapping_sub(event_time)))
}

fn eligible_target(own_process: bool, own_note: bool, shell: bool) -> bool {
    if own_process { own_note } else { !shell }
}

fn remember_window(state: &AppState, hwnd: HWND, at: u64, allow_own: impl Fn(isize) -> bool) {
    // Reserve before native/window lookups: a reentrant newer callback may finish
    // during them. Do not hold the mutex over a native or Tauri call.
    let observation = TARGET_ORDER.lock().unwrap_or_else(|e| e.into_inner()).reserve(at);
    if hwnd.is_invalid() {
        return;
    }
    let hwnd = root(hwnd);
    let own = window_pid(hwnd) == std::process::id();
    let own_note = own && allow_own(hwnd.0 as isize);
    let shell = !own && SHELL_CLASSES.contains(&class_name(hwnd).as_str());
    if eligible_target(own, own_note, shell) {
        let mut order = TARGET_ORDER.lock().unwrap_or_else(|e| e.into_inner());
        if order.accept(observation) {
            state.set_paste_target(hwnd.0 as isize);
        }
    }
}

unsafe extern "system" fn foreground_changed(
    _hook: HWINEVENTHOOK, event: u32, hwnd: HWND, _object: i32, _child: i32, _thread: u32, event_time: u32,
) {
    if event != EVENT_SYSTEM_FOREGROUND {
        return;
    }
    // No Rust unwind may cross the Windows callback boundary.
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let app = FOREGROUND_TRACKING.with(|tracking| tracking.borrow().as_ref().map(|tracking| tracking.app.clone()));
        let Some(app) = app else { return };
        let Some(state) = app.try_state::<AppState>() else { return };
        let at = event_uptime(unsafe { GetTickCount64() }, event_time);
        // Use the event HWND, not the foreground at callback delivery: focus may
        // already have returned to the flyout while this notification was queued.
        remember_window(&state, hwnd, at, |candidate| {
            app.webview_windows().into_iter().any(|(label, window)| {
                label.starts_with("note-") && window.hwnd().is_ok_and(|hwnd| hwnd.0 as isize == candidate)
            })
        });
    }));
    if result.is_err() {
        log::warn!("foreground target tracking callback failed");
    }
}

/// Track every foreground transition while the flyout remains open. Registration,
/// callbacks and removal use the same existing UI message-pump thread.
pub fn start_foreground_tracking(app: &AppHandle) -> AppResult<()> {
    let (tx, rx) = mpsc::channel();
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let result = FOREGROUND_TRACKING.with(|tracking| {
            if tracking.borrow().is_some() {
                return Ok(());
            }
            let hook = unsafe {
                SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, None, Some(foreground_changed), 0, 0, WINEVENT_OUTOFCONTEXT)
            };
            if hook.is_invalid() {
                return Err(AppError::Other("foreground target tracking could not start".into()));
            }
            *tracking.borrow_mut() = Some(ForegroundTracking { app: handle.clone(), hook });
            Ok(())
        });
        let _ = tx.send(result);
    })?;
    rx.recv().map_err(|_| AppError::Other("foreground target tracking was interrupted".into()))?
}

/// Called during application exit. Unhook on the registering thread, and clear
/// the callback's AppHandle first so late/reentrant notifications are harmless.
pub fn stop_foreground_tracking(app: &AppHandle) {
    if let Err(error) = app.run_on_main_thread(|| {
        let tracking = FOREGROUND_TRACKING.with(|tracking| tracking.borrow_mut().take());
        if let Some(tracking) = tracking
            && !unsafe { UnhookWinEvent(tracking.hook) }.as_bool() {
                log::warn!("foreground target tracking could not stop");
            }
    }) {
        log::warn!("dispatch foreground target tracking shutdown: {error}");
    }
}

fn class_name(hwnd: HWND) -> String {
    let mut buf = [0u16; 128];
    let n = unsafe { GetClassNameW(hwnd, &mut buf) };
    String::from_utf16_lossy(&buf[..n.max(0) as usize])
}

fn window_pid(hwnd: HWND) -> u32 {
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    pid
}

fn root(hwnd: HWND) -> HWND {
    let r = unsafe { GetAncestor(hwnd, GA_ROOT) };
    if r.is_invalid() { hwnd } else { r }
}

/// Remembers the window that was active before the flyout opened (PRD F3-7).
///
/// Our own windows (flyout, library, settings, tray menu) and shell surfaces (taskbar, tray
/// overflow) are skipped so they never replace the last real target; `allow_own` lets our
/// sticky-note windows through so Ctrl+Shift+V from a note pastes back into it (PRD F4-13).
pub fn remember_foreground(state: &AppState, allow_own: impl Fn(isize) -> bool) {
    let at = unsafe { GetTickCount64() };
    remember_window(state, unsafe { GetForegroundWindow() }, at, allow_own);
}

/// Integrity level RID of a process token, e.g. 0x2000 medium, 0x3000 high.
unsafe fn token_integrity(process: HANDLE) -> Option<u32> {
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(process, TOKEN_QUERY, &mut token).ok()?;
        let mut len = 0u32;
        let _ = GetTokenInformation(token, TokenIntegrityLevel, None, 0, &mut len);
        let mut buf = vec![0u64; (len as usize).div_ceil(8).max(1)];
        let ok = GetTokenInformation(token, TokenIntegrityLevel, Some(buf.as_mut_ptr().cast()), len, &mut len);
        let _ = CloseHandle(token);
        ok.ok()?;
        let label = &*(buf.as_ptr() as *const TOKEN_MANDATORY_LABEL);
        let sid = label.Label.Sid;
        let count = *GetSidSubAuthorityCount(sid);
        if count == 0 {
            return None;
        }
        Some(*GetSidSubAuthority(sid, u32::from(count) - 1))
    }
}

fn process_integrity(pid: u32) -> Option<u32> {
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let il = token_integrity(process);
        let _ = CloseHandle(process);
        il
    }
}

/// UIPI drops injected input aimed at a process with a higher integrity level (e.g. an app
/// run as administrator) without reporting an error, so this has to be checked up front (PRD R4).
fn blocked_by_uipi(hwnd: HWND) -> bool {
    let own = unsafe { token_integrity(GetCurrentProcess()) }.unwrap_or(SECURITY_MANDATORY_MEDIUM_RID);
    match process_integrity(window_pid(hwnd)) {
        Some(target) => target > own,
        // The token of an elevated process can't be opened from a non-elevated one.
        None => own < SECURITY_MANDATORY_HIGH_RID,
    }
}

/// The remembered window if it can receive a synthetic Ctrl+V; None when there is no target,
/// it has been closed, or it is elevated above us.
pub fn usable_target(state: &AppState) -> Option<HWND> {
    let hwnd = HWND(state.paste_target() as *mut _);
    if hwnd.is_invalid() || !unsafe { IsWindow(Some(hwnd)) }.as_bool() || !unsafe { IsWindowVisible(hwnd) }.as_bool() {
        return None;
    }
    if blocked_by_uipi(hwnd) {
        log::info!("paste target is elevated; falling back to manual paste");
        return None;
    }
    Some(hwnd)
}

/// Waits until `hwnd` is the foreground window.
pub fn wait_foreground(hwnd: HWND) -> bool {
    let deadline = Instant::now() + ACTIVATE_TIMEOUT;
    loop {
        if root(unsafe { GetForegroundWindow() }) == hwnd {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(15));
    }
}

/// Brings `hwnd` to the foreground and confirms it really got there.
pub fn activate(hwnd: HWND) -> bool {
    if !unsafe { SetForegroundWindow(hwnd) }.as_bool() {
        return false;
    }
    wait_foreground(hwnd)
}

fn key(vk: VIRTUAL_KEY, up: bool) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: 0,
                dwFlags: if up { KEYEVENTF_KEYUP } else { KEYBD_EVENT_FLAGS(0) },
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn is_down(vk: VIRTUAL_KEY) -> bool {
    (unsafe { GetAsyncKeyState(i32::from(vk.0)) } as u16) & 0x8000 != 0
}

/// Sends Ctrl+V to the (already activated) foreground window. Modifiers still physically held
/// from the shortcut (Shift, Alt, Win) are released first so the target sees a plain Ctrl+V.
pub fn send_paste(target: HWND) -> bool {
    std::thread::sleep(FOCUS_SETTLE);
    let held: Vec<VIRTUAL_KEY> = [
        VK_LSHIFT, VK_RSHIFT, VK_SHIFT,
        VK_LCONTROL, VK_RCONTROL,
        VK_LMENU, VK_RMENU, VK_MENU,
        VK_LWIN, VK_RWIN,
    ]
    .into_iter()
    .filter(|&vk| is_down(vk))
    .collect();
    let mut inputs = Vec::with_capacity(held.len() + 6);
    if held.iter().any(|&vk| matches!(vk, VK_LMENU | VK_RMENU | VK_MENU | VK_LWIN | VK_RWIN)) {
        inputs.extend([key(VK_MASK, false), key(VK_MASK, true)]);
    }
    inputs.extend(held.iter().map(|&vk| key(vk, true)));
    inputs.extend([key(VK_CONTROL, false), key(VK_V, false), key(VK_V, true), key(VK_CONTROL, true)]);
    // Focus can change during the settle interval or while collecting modifiers.
    // Leave the clipboard ready for manual paste rather than inject into another app.
    if target.is_invalid() || root(unsafe { GetForegroundWindow() }) != target {
        return false;
    }
    let sent = unsafe { SendInput(&inputs, size_of::<INPUT>() as i32) };
    sent as usize == inputs.len()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persistent_flyout_tracks_latest_external_or_note_target_and_skips_own_panels() {
        let mut order = TargetOrder::default();
        let mut target = None;
        // External A -> external B -> flyout -> settings -> shell -> own note.
        for (at, hwnd, own, note, shell, expected) in [
            (1, 101, false, false, false, Some(101)),
            (2, 202, false, false, false, Some(202)),
            (3, 303, true, false, false, Some(202)),
            (4, 404, true, false, false, Some(202)),
            (5, 505, false, false, true, Some(202)),
            (6, 606, true, true, false, Some(606)),
        ] {
            let observation = order.reserve(at);
            if eligible_target(own, note, shell) && order.accept(observation) {
                target = Some(hwnd);
            }
            assert_eq!(target, expected);
        }
    }

    #[test]
    fn delayed_or_reentrant_target_observation_cannot_replace_a_newer_one() {
        let mut order = TargetOrder::default();
        let outer = order.reserve(100);
        let newer = order.reserve(101);
        assert!(order.accept(newer));
        assert!(!order.accept(outer), "reentrant newer eligible target already won");
        let delayed = order.reserve(99);
        assert!(!order.accept(delayed), "older event delivered after an immediate foreground snapshot");
        let same_tick = order.reserve(101);
        assert!(order.accept(same_tick), "sequential events may share a millisecond");
        let before_ignored_panel = order.reserve(102);
        let _ignored_panel = order.reserve(103);
        assert!(order.accept(before_ignored_panel), "an ignored own panel must not erase the preceding real target");
    }

    #[test]
    fn foreground_event_time_expands_across_u32_uptime_wrap() {
        let wrap = 1u64 << 32;
        assert_eq!(event_uptime(wrap + 20, u32::MAX - 4), wrap - 5);
        assert_eq!(event_uptime(wrap + 20, 15), wrap + 15);
        assert_eq!(event_uptime(3 * wrap + 20, 15), 3 * wrap + 15);
    }
}
