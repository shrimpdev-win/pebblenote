//! Windows session lifecycle, display/unlock notifications, and external WM_CLOSE protection.
//!
//! Creates a hidden **top-level** Win32 window (not `HWND_MESSAGE`, which does not receive
//! `WM_QUERYENDSESSION`, `WM_ENDSESSION`, or `WM_DISPLAYCHANGE` broadcasts) on the main UI
//! thread to:
//! 1. Track OS session shutdown (`WM_QUERYENDSESSION` / `WM_ENDSESSION` + `SM_SHUTTINGDOWN`)
//!    so external `WM_CLOSE` messages during reboot/logoff/Restart Manager never flip
//!    `notes.visible = 0`.
//! 2. Perform a fast, best-effort geometry flush and passive SQLite WAL checkpoint on actual
//!    session end (`WM_ENDSESSION` with `wParam != 0`, and idempotently in `RunEvent::Exit`).
//! 3. Schedule debounced sticky-note reconciliation on `WM_DISPLAYCHANGE` and
//!    `WM_WTSSESSION_CHANGE` (`WTS_SESSION_UNLOCK` / console/remote connect) to recover
//!    notes that failed to show or landed off-screen during ARSO pre-unlock boot.
//! 4. Track per-HWND interactive close intent (`WM_SYSCOMMAND(SC_CLOSE)` on a focused note
//!    or WebView2 `AcceleratorKeyPressed(Alt+F4)`) so external `WM_CLOSE` (Restart Manager,
//!    updaters, `taskkill`, shutdown helpers) cannot persist `visible = 0`.

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager, WebviewWindow};

#[cfg(windows)]
use webview2_com::AcceleratorKeyPressedEventHandler;
#[cfg(windows)]
use webview2_com::Microsoft::Web::WebView2::Win32::{
    COREWEBVIEW2_KEY_EVENT_KIND, COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN,
    COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN,
};
#[cfg(windows)]
use windows::Win32::{
    Foundation::{FreeLibrary, HMODULE, HWND, LPARAM, LRESULT, WPARAM},
    System::LibraryLoader::{GetModuleHandleW, GetProcAddress, LoadLibraryW},
    UI::{
        Input::KeyboardAndMouse::{GetFocus, VK_F4},
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{
            CreateWindowExW, DefWindowProcW, DestroyWindow, GetForegroundWindow, GetSystemMetrics,
            IsChild, RegisterClassExW, SC_CLOSE, SM_SHUTTINGDOWN, WM_DISPLAYCHANGE, WM_ENDSESSION,
            WM_NCDESTROY, WM_QUERYENDSESSION, WM_SYSCOMMAND, WM_WTSSESSION_CHANGE, WNDCLASSEXW,
            WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_OVERLAPPED,
        },
    },
};
#[cfg(windows)]
use windows::core::{BOOL, s, w};

/// Maximum delay between an interactive close trigger (`WM_SYSCOMMAND(SC_CLOSE)` or
/// WebView2 `Alt+F4`) and the resulting `WM_CLOSE` / `WindowEvent::CloseRequested`.
const INTERACTIVE_CLOSE_TTL: Duration = Duration::from_millis(500);

#[cfg(windows)]
const CLOSE_GUARD_SUBCLASS_ID: usize = 0x504e_4347;
#[cfg(windows)]
const NOTIFY_FOR_THIS_SESSION: u32 = 0;
const WTS_CONSOLE_CONNECT: u32 = 0x1;
const WTS_REMOTE_CONNECT: u32 = 0x3;
const WTS_SESSION_UNLOCK: u32 = 0x8;

static SESSION_SHUTTING_DOWN: AtomicBool = AtomicBool::new(false);
static EXIT_FLUSHED: AtomicBool = AtomicBool::new(false);
static SESSION_HWND: AtomicIsize = AtomicIsize::new(0);
static INTERACTIVE_CLOSE: LazyLock<Mutex<CloseGuardState>> = LazyLock::new(Default::default);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CloseIgnoreReason {
    /// Interactive system close (`Alt+F4` / `Alt+Space` -> Close) on any sticky note.
    /// Repeated `Alt+F4` presses when shutting down Windows pass focus from closed apps onto
    /// open sticky notes; ignoring system close prevents notes from silently saving `visible = 0`
    /// and disappearing on the next boot. Notes are hidden only via explicit UI controls.
    Interactive,
    /// OS session shutdown/reboot/logoff is in progress; never alter `notes.visible`.
    Shutdown,
    /// External `WM_CLOSE` (Restart Manager, updater, `taskkill`, shutdown utility) without
    /// interactive user close intent; keep `notes.visible` intact.
    External,
}

#[derive(Default)]
struct CloseGuardState {
    marks: BTreeMap<isize, Instant>,
}

impl CloseGuardState {
    fn mark(&mut self, key: isize, now: Instant) {
        self.marks.insert(key, now);
    }

    fn take_fresh(&mut self, key: isize, now: Instant) -> bool {
        self.marks
            .remove(&key)
            .is_some_and(|at| now.saturating_duration_since(at) <= INTERACTIVE_CLOSE_TTL)
    }

    fn forget(&mut self, key: isize) {
        self.marks.remove(&key);
    }
}

pub(crate) fn decide_close(shutting_down: bool, interactive: bool) -> CloseIgnoreReason {
    if shutting_down {
        CloseIgnoreReason::Shutdown
    } else if interactive {
        CloseIgnoreReason::Interactive
    } else {
        CloseIgnoreReason::External
    }
}

fn is_session_unlock_event(code: u32) -> bool {
    matches!(code, WTS_SESSION_UNLOCK | WTS_CONSOLE_CONNECT | WTS_REMOTE_CONNECT)
}

#[cfg(windows)]
fn is_alt_f4_key_event(kind: COREWEBVIEW2_KEY_EVENT_KIND, virtual_key: u32, menu_key_down: bool) -> bool {
    matches!(kind, COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN | COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN)
        && virtual_key == u32::from(VK_F4.0)
        && menu_key_down
}

#[cfg(windows)]
fn is_sc_close_wparam(wparam: usize) -> bool {
    // Windows reserves the four low-order bits of WM_SYSCOMMAND wParam for internal use.
    (wparam & 0xFFF0) == SC_CLOSE as usize
}

/// Returns `true` when Windows session shutdown/logoff/Restart Manager is underway.
pub fn is_shutting_down() -> bool {
    if SESSION_SHUTTING_DOWN.load(Ordering::SeqCst) {
        return true;
    }
    #[cfg(windows)]
    {
        unsafe { GetSystemMetrics(SM_SHUTTINGDOWN) != 0 }
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// Best-effort fast flush for OS session termination (`WM_ENDSESSION`) and process exit
/// (`RunEvent::Exit`). Idempotent so it runs at most once even if both hooks fire.
/// Never touches `notes.visible`.
pub fn flush_on_exit(app: &AppHandle) {
    if EXIT_FLUSHED.swap(true, Ordering::SeqCst) {
        return;
    }
    crate::stickies::flush_geometry_best_effort(app);
    crate::flyout::flush_geometry_best_effort(app);
    if let Some(state) = app.try_state::<crate::state::AppState>() {
        crate::db::checkpoint_passive(&state.pool);
    }
}

#[cfg(windows)]
struct MonitorState {
    app: AppHandle,
    hwnd: HWND,
    wts_registered: bool,
    wts_module: Option<HMODULE>,
}

#[cfg(windows)]
thread_local! {
    static MONITOR: RefCell<Option<MonitorState>> = const { RefCell::new(None) };
}

#[cfg(windows)]
type WtsRegisterFn = unsafe extern "system" fn(HWND, u32) -> BOOL;
#[cfg(windows)]
type WtsUnregisterFn = unsafe extern "system" fn(HWND) -> BOOL;

#[cfg(windows)]
fn register_wts_notification(hwnd: HWND) -> (bool, Option<HMODULE>) {
    unsafe {
        let Ok(module) = LoadLibraryW(w!("wtsapi32.dll")) else {
            return (false, None);
        };
        let Some(proc_addr) = GetProcAddress(module, s!("WTSRegisterSessionNotification")) else {
            return (false, Some(module));
        };
        let register: WtsRegisterFn = std::mem::transmute(proc_addr);
        let registered = register(hwnd, NOTIFY_FOR_THIS_SESSION).as_bool();
        if !registered {
            log::warn!("session monitor: WTSRegisterSessionNotification failed");
        }
        (registered, Some(module))
    }
}

#[cfg(windows)]
fn unregister_wts_notification(hwnd: HWND, registered: bool, module: Option<HMODULE>) {
    let Some(module) = module else { return };
    unsafe {
        if registered
            && let Some(proc_addr) = GetProcAddress(module, s!("WTSUnRegisterSessionNotification"))
        {
            let unregister: WtsUnregisterFn = std::mem::transmute(proc_addr);
            let _ = unregister(hwnd);
        }
        let _ = FreeLibrary(module);
    }
}

#[cfg(windows)]
unsafe extern "system" fn monitor_wndproc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    let handled = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| -> Option<LRESULT> {
        match msg {
            WM_QUERYENDSESSION => {
                SESSION_SHUTTING_DOWN.store(true, Ordering::SeqCst);
                log::info!("session WM_QUERYENDSESSION received; protecting open note visibility");
                Some(LRESULT(1))
            }
            WM_ENDSESSION => {
                if wp.0 == 0 {
                    SESSION_SHUTTING_DOWN.store(false, Ordering::SeqCst);
                    log::info!("session WM_ENDSESSION cancelled");
                } else {
                    SESSION_SHUTTING_DOWN.store(true, Ordering::SeqCst);
                    log::info!("session WM_ENDSESSION confirmed; flushing geometry and WAL");
                    let app = MONITOR.with(|m| m.borrow().as_ref().map(|s| s.app.clone()));
                    if let Some(app) = app {
                        flush_on_exit(&app);
                    }
                }
                Some(LRESULT(0))
            }
            WM_DISPLAYCHANGE => {
                let app = MONITOR.with(|m| m.borrow().as_ref().map(|s| s.app.clone()));
                if let Some(app) = app {
                    log::info!("display topology changed (WM_DISPLAYCHANGE); scheduling note reconciliation");
                    crate::stickies::schedule_reconcile(&app, "display_change");
                }
                None
            }
            WM_WTSSESSION_CHANGE => {
                let code = wp.0 as u32;
                if is_session_unlock_event(code) {
                    let app = MONITOR.with(|m| m.borrow().as_ref().map(|s| s.app.clone()));
                    if let Some(app) = app {
                        log::info!("session unlock/connect ({code}); syncing desk and scheduling note reconciliation");
                        crate::desk::sync_foreground(&app);
                        crate::stickies::schedule_reconcile(&app, "session_unlock");
                    }
                }
                Some(LRESULT(0))
            }
            WM_NCDESTROY => {
                let prev = MONITOR.with(|m| m.borrow_mut().take());
                if let Some(state) = prev {
                    unregister_wts_notification(state.hwnd, state.wts_registered, state.wts_module);
                }
                SESSION_HWND.store(0, Ordering::SeqCst);
                None
            }
            _ => None,
        }
    }));
    match handled {
        Ok(Some(result)) => result,
        Ok(None) | Err(_) => unsafe { DefWindowProcW(hwnd, msg, wp, lp) },
    }
}

/// Starts the hidden top-level Win32 session monitor on the main UI thread.
pub fn start(app: &AppHandle) {
    #[cfg(windows)]
    {
        let handle = app.clone();
        if let Err(error) = app.run_on_main_thread(move || {
            if SESSION_HWND.load(Ordering::SeqCst) != 0 {
                return;
            }
            let hinstance = unsafe { GetModuleHandleW(None) }.ok();
            let class_name = w!("PebbleNoteSessionMonitor");
            let wc = WNDCLASSEXW {
                cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                lpfnWndProc: Some(monitor_wndproc),
                hInstance: hinstance.map(Into::into).unwrap_or_default(),
                lpszClassName: class_name,
                ..Default::default()
            };
            // Ignore ERROR_CLASS_ALREADY_EXISTS if registered earlier in this process.
            unsafe { RegisterClassExW(&wc) };
            let hwnd = match unsafe {
                CreateWindowExW(
                    WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                    class_name,
                    w!("PebbleNote Session Monitor"),
                    WS_OVERLAPPED,
                    0,
                    0,
                    0,
                    0,
                    None, // Top-level (NOT HWND_MESSAGE) so OS broadcasts arrive.
                    None,
                    hinstance.map(Into::into),
                    None,
                )
            } {
                Ok(hwnd) if !hwnd.is_invalid() => hwnd,
                Ok(_) => {
                    log::warn!("session monitor: CreateWindowExW returned invalid handle");
                    return;
                }
                Err(error) => {
                    log::warn!("session monitor: CreateWindowExW failed: {error}");
                    return;
                }
            };
            let (wts_registered, wts_module) = register_wts_notification(hwnd);
            SESSION_HWND.store(hwnd.0 as isize, Ordering::SeqCst);
            MONITOR.with(|m| {
                *m.borrow_mut() = Some(MonitorState {
                    app: handle,
                    hwnd,
                    wts_registered,
                    wts_module,
                });
            });
            log::info!("session monitor started (wts={wts_registered})");
        }) {
            log::warn!("session monitor dispatch failed: {error}");
        }
    }
    #[cfg(not(windows))]
    {
        let _ = app;
    }
}

/// Destroys the hidden session monitor window on exit (must run on the owning UI thread).
pub fn stop() {
    #[cfg(windows)]
    {
        let raw = SESSION_HWND.swap(0, Ordering::SeqCst);
        if raw != 0 {
            let hwnd = HWND(raw as *mut _);
            let _ = unsafe { DestroyWindow(hwnd) };
        }
    }
}

#[cfg(windows)]
fn is_hwnd_user_focused(hwnd: HWND) -> bool {
    if hwnd.0.is_null() {
        return false;
    }
    unsafe {
        if GetForegroundWindow() == hwnd {
            return true;
        }
        let focus = GetFocus();
        !focus.is_invalid() && (focus == hwnd || IsChild(hwnd, focus).as_bool())
    }
}

#[cfg(windows)]
fn mark_interactive_close(hwnd: HWND, now: Instant) {
    INTERACTIVE_CLOSE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .mark(hwnd.0 as isize, now);
}

#[cfg(windows)]
fn take_interactive_close(hwnd: HWND, now: Instant) -> bool {
    INTERACTIVE_CLOSE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take_fresh(hwnd.0 as isize, now)
}

#[cfg(windows)]
fn forget_interactive_close(hwnd: HWND) {
    INTERACTIVE_CLOSE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .forget(hwnd.0 as isize);
}

#[cfg(windows)]
unsafe extern "system" fn close_guard_subclass(
    hwnd: HWND,
    msg: u32,
    wp: WPARAM,
    lp: LPARAM,
    id: usize,
    _: usize,
) -> LRESULT {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if msg == WM_SYSCOMMAND && is_sc_close_wparam(wp.0) {
            if !is_shutting_down() && is_hwnd_user_focused(hwnd) {
                mark_interactive_close(hwnd, Instant::now());
            }
        } else if msg == WM_NCDESTROY {
            forget_interactive_close(hwnd);
            let _ = unsafe { RemoveWindowSubclass(hwnd, Some(close_guard_subclass), id) };
        }
    }));
    unsafe { DefSubclassProc(hwnd, msg, wp, lp) }
}

/// Installs per-note interactive-close tracking on the owning UI thread:
/// 1. Win32 subclass capturing `WM_SYSCOMMAND(SC_CLOSE)` on a focused note (covers Tao-focused
///    `Alt+F4`, `Alt+Space -> Close`, and WebView2-forwarded `SC_CLOSE`).
/// 2. WebView2 `AcceleratorKeyPressed` listener capturing `Alt+F4` while the WebView2 editor
///    child window owns focus (covers WebView2 versions that post `WM_CLOSE` directly).
pub(crate) fn install_close_guard(window: &WebviewWindow) {
    #[cfg(windows)]
    {
        let Ok(hwnd) = window.hwnd() else {
            return;
        };
        if !unsafe { SetWindowSubclass(hwnd, Some(close_guard_subclass), CLOSE_GUARD_SUBCLASS_ID, 0) }.as_bool() {
            log::warn!("note close guard subclass failed ({})", window.label());
        }
        let hwnd_raw = hwnd.0 as isize;
        let label = window.label().to_owned();
        if let Err(error) = window.with_webview(move |webview| {
            let handler = AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut kind = COREWEBVIEW2_KEY_EVENT_KIND::default();
                let mut vk = 0u32;
                let mut status = Default::default();
                unsafe {
                    args.KeyEventKind(&mut kind)?;
                    args.VirtualKey(&mut vk)?;
                    args.PhysicalKeyStatus(&mut status)?;
                }
                let hwnd = HWND(hwnd_raw as *mut _);
                if is_alt_f4_key_event(kind, vk, status.IsMenuKeyDown.as_bool())
                    && !is_shutting_down()
                    && is_hwnd_user_focused(hwnd)
                {
                    mark_interactive_close(hwnd, Instant::now());
                }
                Ok(())
            }));
            let mut token = 0i64;
            if let Err(error) = unsafe { webview.controller().add_AcceleratorKeyPressed(&handler, &mut token) } {
                log::warn!("note close guard accelerator hook unavailable ({label}): {error}");
            }
        }) {
            log::warn!("dispatch note close guard ({}): {error}", window.label());
        }
    }
    #[cfg(not(windows))]
    {
        let _ = window;
    }
}

/// Classifies a `WindowEvent::CloseRequested` on a sticky note window.
pub(crate) fn classify_note_close(window: &WebviewWindow) -> CloseIgnoreReason {
    let shutting_down = is_shutting_down();
    #[cfg(windows)]
    let interactive = window
        .hwnd()
        .ok()
        .is_some_and(|hwnd| take_interactive_close(hwnd, Instant::now()));
    #[cfg(not(windows))]
    let interactive = {
        let _ = window;
        true
    };
    decide_close(shutting_down, interactive)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shutdown_always_blocks_persisting_close_even_with_interactive_mark() {
        assert_eq!(decide_close(true, true), CloseIgnoreReason::Shutdown);
        assert_eq!(decide_close(true, false), CloseIgnoreReason::Shutdown);
    }

    #[test]
    fn external_wm_close_without_interactive_mark_does_not_persist_hide() {
        assert_eq!(decide_close(false, false), CloseIgnoreReason::External);
    }

    #[test]
    fn alt_f4_never_hides_any_sticky_note() {
        assert_eq!(decide_close(false, true), CloseIgnoreReason::Interactive);
    }

    #[test]
    fn interactive_close_mark_is_one_shot_and_expires_after_ttl() {
        let mut state = CloseGuardState::default();
        let start = Instant::now();
        state.mark(42, start);
        assert!(state.take_fresh(42, start + Duration::from_millis(100)));
        // Consumed: a second WM_CLOSE without a fresh interactive trigger is treated as external.
        assert!(!state.take_fresh(42, start + Duration::from_millis(120)));

        state.mark(99, start);
        assert!(
            !state.take_fresh(99, start + INTERACTIVE_CLOSE_TTL + Duration::from_millis(1)),
            "stale interactive mark must expire"
        );

        state.mark(7, start);
        state.forget(7);
        assert!(!state.take_fresh(7, start));
    }

    #[test]
    fn session_unlock_events_match_expected_wts_codes() {
        assert!(is_session_unlock_event(WTS_SESSION_UNLOCK));
        assert!(is_session_unlock_event(WTS_CONSOLE_CONNECT));
        assert!(is_session_unlock_event(WTS_REMOTE_CONNECT));
        assert!(!is_session_unlock_event(0x7)); // WTS_SESSION_LOCK
        assert!(!is_session_unlock_event(0x6)); // WTS_SESSION_LOGOFF
    }

    #[cfg(windows)]
    #[test]
    fn sc_close_mask_and_alt_f4_detection_match_win32_rules() {
        assert!(is_sc_close_wparam(SC_CLOSE as usize));
        assert!(is_sc_close_wparam((SC_CLOSE as usize) | 0x000F));
        assert!(!is_sc_close_wparam(0xF020)); // SC_MINIMIZE

        assert!(is_alt_f4_key_event(
            COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN,
            u32::from(VK_F4.0),
            true,
        ));
        assert!(is_alt_f4_key_event(
            COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN,
            u32::from(VK_F4.0),
            true,
        ));
        assert!(!is_alt_f4_key_event(
            COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN,
            u32::from(VK_F4.0),
            false,
        ));
        assert!(!is_alt_f4_key_event(
            COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN,
            0x41,
            true,
        ));
    }
}
