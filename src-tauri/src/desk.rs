//! Notes pinned to the desktop (PRD F4-24, BK-10).
//!
//! A pinned note is the ordinary, editable `note-{id}` window kept at the bottom of the window
//! stack: every other window covers it, and it shows wherever the desktop shows. When "Show
//! desktop" (Win+D) raises the desktop above all normal windows, the pinned notes come forward so
//! they remain visible on the desktop, and they go back down as soon as another window is
//! activated or restored above the desktop. Clicking or right-clicking exposed wallpaper while
//! ordinary windows remain open leaves the desktop at the bottom of the stack, so pinned notes
//! stay behind those windows instead of jumping to the front.
//!
//! Nothing here depends on Explorer's window layout: the note stays a top-level window of this
//! process, so an Explorer restart, a wallpaper change or a display change leaves it alone.
//! Only the foreground window's class name and whether any ordinary visible window sits above it
//! in the Z-order are inspected.

use std::cell::RefCell;
use std::collections::BTreeSet;
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Dwm::{DWMWA_CLOAKED, DwmGetWindowAttribute};
use windows::Win32::System::Threading::GetCurrentProcessId;
use windows::Win32::UI::Accessibility::{HWINEVENTHOOK, SetWinEventHook};
use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
use windows::Win32::UI::WindowsAndMessaging::{
    EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_MINIMIZEEND, GA_ROOT, GW_HWNDNEXT, GW_HWNDPREV, GWL_EXSTYLE, GetAncestor,
    GetClassNameW, GetForegroundWindow, GetTopWindow, GetWindow, GetWindowLongPtrW, GetWindowRect,
    GetWindowThreadProcessId, HWND_BOTTOM, HWND_NOTOPMOST, HWND_TOP, HWND_TOPMOST, IsIconic, IsWindowVisible,
    SW_SHOWNOACTIVATE, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SetWindowPos, ShowWindow, WINDOWPOS,
    WINEVENT_OUTOFCONTEXT, WM_NCDESTROY, WM_WINDOWPOSCHANGING, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
    WS_EX_TOPMOST, WS_EX_TRANSPARENT,
};

use crate::db::notes;
use crate::error::{AppError, AppResult};
use crate::state::AppState;

const SUBCLASS_ID: usize = 0x504e_4445;

/// The desktop is the foreground window, so the pinned notes are in front of everything.
static RAISED: AtomicBool = AtomicBool::new(false);

thread_local! {
    // Pinned note windows. Only the UI thread that owns them touches this, and a borrow is
    // never held across a native call (which may dispatch messages back into `subclass`).
    static PINNED: RefCell<BTreeSet<isize>> = const { RefCell::new(BTreeSet::new()) };
}

fn pinned() -> Vec<HWND> {
    PINNED.with(|windows| windows.borrow().iter().map(|&hwnd| HWND(hwnd as _)).collect())
}

/// Only meaningful on the UI thread, which owns the note windows.
pub(crate) fn is_pinned(hwnd: HWND) -> bool {
    PINNED.with(|windows| windows.borrow().contains(&(hwnd.0 as isize)))
}

/// Finds the lowest other `WS_EX_TOPMOST` window so a raised desktop note stays above the
/// Win+D desktop while remaining behind the taskbar, context menus, and always-on-top windows.
fn lowest_other_topmost(exclude: HWND) -> Option<HWND> {
    let mut cur = unsafe { GetTopWindow(None) }.ok();
    let mut lowest = None;
    for _ in 0..4096 {
        let Some(hwnd) = cur else { break };
        let ex = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } as u32;
        if ex & WS_EX_TOPMOST.0 == 0 {
            break;
        }
        if hwnd != exclude && !is_pinned(hwnd) {
            lowest = Some(hwnd);
        }
        cur = unsafe { GetWindow(hwnd, GW_HWNDNEXT) }.ok();
    }
    lowest
}

/// Puts a pinned window where the current state wants it, without moving or activating it.
fn place(hwnd: HWND) {
    let keep = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;
    unsafe {
        if RAISED.load(Ordering::SeqCst) {
            // "Show desktop" hides ordinary windows; only the topmost band stays in front.
            // Place at the bottom of the topmost band so always-on-top apps, the taskbar,
            // and context menus stay above the pinned note.
            if IsIconic(hwnd).as_bool() {
                let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            }
            let _ = SetWindowPos(hwnd, Some(HWND_TOPMOST), 0, 0, 0, 0, keep);
            if let Some(anchor) = lowest_other_topmost(hwnd) {
                let _ = SetWindowPos(hwnd, Some(anchor), 0, 0, 0, 0, keep);
            }
        } else {
            let _ = SetWindowPos(hwnd, Some(HWND_NOTOPMOST), 0, 0, 0, 0, keep);
            let _ = SetWindowPos(hwnd, Some(HWND_BOTTOM), 0, 0, 0, 0, keep);
        }
    }
}

/// Pins a note window. Runs on the UI thread that owns the window.
pub(crate) fn pin(window: &WebviewWindow) -> AppResult<()> {
    // "Minimize all" (Win+M) must not take a pinned note off the desktop.
    window.set_minimizable(false)?;
    pin_hwnd(window.hwnd()?)
}

fn pin_hwnd(hwnd: HWND) -> AppResult<()> {
    if !unsafe { SetWindowSubclass(hwnd, Some(subclass), SUBCLASS_ID, 0) }.as_bool() {
        return Err(AppError::Other("could not pin the note to the desktop".into()));
    }
    PINNED.with(|windows| windows.borrow_mut().insert(hwnd.0 as isize));
    place(hwnd);
    Ok(())
}

/// Turns a pinned window back into an ordinary one, in front. Runs on the owning UI thread.
pub(crate) fn release(window: &WebviewWindow) -> AppResult<()> {
    if release_hwnd(window.hwnd()?) {
        window.set_minimizable(true)?;
    }
    Ok(())
}

fn release_hwnd(hwnd: HWND) -> bool {
    if !PINNED.with(|windows| windows.borrow_mut().remove(&(hwnd.0 as isize))) {
        return false;
    }
    let keep = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;
    unsafe {
        let _ = RemoveWindowSubclass(hwnd, Some(subclass), SUBCLASS_ID);
        let _ = SetWindowPos(hwnd, Some(HWND_NOTOPMOST), 0, 0, 0, 0, keep);
        let _ = SetWindowPos(hwnd, Some(HWND_TOP), 0, 0, 0, 0, keep);
    }
    true
}

unsafe extern "system" fn subclass(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM, id: usize, _: usize) -> LRESULT {
    if msg == WM_NCDESTROY {
        PINNED.with(|windows| windows.borrow_mut().remove(&(hwnd.0 as isize)));
        let _ = unsafe { RemoveWindowSubclass(hwnd, Some(subclass), id) };
    }
    // Whatever asks for a new place in the stack (a click, Tao, another window closing), a
    // pinned note stays at the bottom unless the desktop is in front.
    if msg == WM_WINDOWPOSCHANGING && lp.0 != 0 && !RAISED.load(Ordering::SeqCst) {
        // WM_WINDOWPOSCHANGING hands out a writable WINDOWPOS for this call.
        let pos = unsafe { &mut *(lp.0 as *mut WINDOWPOS) };
        pos.hwndInsertAfter = HWND_BOTTOM;
        pos.flags &= !SWP_NOZORDER;
    }
    unsafe { DefSubclassProc(hwnd, msg, wp, lp) }
}

#[derive(Debug, PartialEq, Eq)]
enum Shift {
    Raise,
    Lower,
    Keep,
}

fn is_desktop_class(class: &str) -> bool {
    matches!(class, "WorkerW" | "Progman")
}

fn is_shell_chrome_class(class: &str) -> bool {
    matches!(class, "WorkerW" | "Progman" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd")
}

struct WindowCandidate<'a> {
    visible: bool,
    iconic: bool,
    cloaked: bool,
    topmost: bool,
    noactivate_tool: bool,
    click_through: bool,
    empty_rect: bool,
    pinned: bool,
    class: &'a str,
}

impl WindowCandidate<'_> {
    /// True when this window is an ordinary visible application window sitting above the
    /// desktop, proving the desktop is at the bottom of the stack rather than raised by Win+D.
    fn covers_desktop(&self) -> bool {
        self.visible
            && !self.iconic
            && !self.cloaked
            && !self.topmost
            && !self.noactivate_tool
            && !self.click_through
            && !self.empty_rect
            && !self.pinned
            && !is_shell_chrome_class(self.class)
    }
}

/// What a new foreground window means for the pinned notes.
///
/// `desktop_covered` is true when at least one ordinary visible application window sits above
/// the desktop window in the Z-order (e.g. clicking or right-clicking exposed wallpaper while
/// other windows remain open). In that case pinned notes must stay at `HWND_BOTTOM` so they do
/// not punch through open windows.
fn shift(class: &str, own_process: bool, pinned: bool, desktop_covered: bool) -> Shift {
    match class {
        // Explorer's desktop: raise only when no ordinary app window sits above it.
        "WorkerW" | "Progman" if !desktop_covered => Shift::Raise,
        "WorkerW" | "Progman" => Shift::Lower,
        // Working in a pinned note changes nothing: it stays where it is.
        _ if own_process && pinned => Shift::Keep,
        _ => Shift::Lower,
    }
}

fn set_raised(raised: bool) {
    if RAISED.swap(raised, Ordering::SeqCst) != raised {
        for hwnd in pinned() {
            place(hwnd);
        }
    }
}

fn initial_raised(shift: Shift) -> bool {
    matches!(shift, Shift::Raise)
}

fn class_name(hwnd: HWND) -> String {
    let mut buffer = [0u16; 64];
    let len = unsafe { GetClassNameW(hwnd, &mut buffer) }.max(0) as usize;
    String::from_utf16_lossy(&buffer[..len])
}

fn is_cloaked(hwnd: HWND) -> bool {
    let mut cloaked: u32 = 0;
    let hr = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            (&mut cloaked as *mut u32).cast::<c_void>(),
            std::mem::size_of::<u32>() as u32,
        )
    };
    hr.is_ok() && cloaked != 0
}

fn window_covers_desktop(hwnd: HWND) -> bool {
    if !unsafe { IsWindowVisible(hwnd) }.as_bool() || unsafe { IsIconic(hwnd) }.as_bool() || is_pinned(hwnd) {
        return false;
    }
    let ex = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } as u32;
    let topmost = ex & WS_EX_TOPMOST.0 != 0;
    let noactivate_tool = (ex & WS_EX_TOOLWINDOW.0 != 0) && (ex & WS_EX_NOACTIVATE.0 != 0);
    let click_through = (ex & WS_EX_LAYERED.0 != 0) && (ex & WS_EX_TRANSPARENT.0 != 0);
    if topmost || noactivate_tool || click_through {
        return false;
    }
    let mut rect = RECT::default();
    let empty_rect = unsafe { GetWindowRect(hwnd, &mut rect) }.is_err()
        || (rect.right - rect.left) <= 1
        || (rect.bottom - rect.top) <= 1;
    if empty_rect || is_cloaked(hwnd) {
        return false;
    }
    let class = class_name(hwnd);
    WindowCandidate {
        visible: true,
        iconic: false,
        cloaked: false,
        topmost,
        noactivate_tool,
        click_through,
        empty_rect,
        pinned: false,
        class: &class,
    }
    .covers_desktop()
}

/// Walks the Z-order strictly above `desktop` (`GW_HWNDPREV`) and reports whether any ordinary
/// visible application window sits above it. `stop_at` bounds traversal in unit tests so real
/// user windows on the host desktop do not interfere.
fn has_normal_window_above_until(desktop: HWND, stop_at: Option<HWND>) -> bool {
    let mut cur = unsafe { GetWindow(desktop, GW_HWNDPREV) }.ok();
    for _ in 0..4096 {
        let Some(hwnd) = cur else { return false };
        if Some(hwnd) == stop_at {
            return false;
        }
        if window_covers_desktop(hwnd) {
            return true;
        }
        cur = unsafe { GetWindow(hwnd, GW_HWNDPREV) }.ok();
    }
    false
}

fn inspect_foreground(hwnd: HWND) -> Shift {
    if hwnd.is_invalid() {
        return Shift::Lower;
    }
    let root = unsafe { GetAncestor(hwnd, GA_ROOT) };
    let root = if root.is_invalid() { hwnd } else { root };
    let class = class_name(root);
    let desktop_covered = is_desktop_class(&class) && has_normal_window_above_until(root, None);
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(root, Some(&mut pid)) };
    shift(&class, pid == unsafe { GetCurrentProcessId() }, is_pinned(root), desktop_covered)
}

fn sync_current_foreground() {
    let fg = unsafe { GetForegroundWindow() };
    let next = inspect_foreground(fg);
    match next {
        Shift::Raise | Shift::Lower => set_raised(initial_raised(next)),
        Shift::Keep => {}
    }
}

unsafe extern "system" fn foreground_changed(_: HWINEVENTHOOK, _: u32, hwnd: HWND, _: i32, _: i32, _: u32, _: u32) {
    if hwnd.is_invalid() {
        return;
    }
    match inspect_foreground(hwnd) {
        Shift::Raise => set_raised(true),
        Shift::Lower => set_raised(false),
        Shift::Keep => {}
    }
}

/// If windows are unminimized (e.g. toggling Win+D back) while the desktop still holds focus,
/// re-check whether ordinary windows are now above the desktop and lower pinned notes promptly.
unsafe extern "system" fn minimize_ended(_: HWINEVENTHOOK, _: u32, _: HWND, _: i32, _: i32, _: u32, _: u32) {
    if RAISED.load(Ordering::SeqCst) {
        sync_current_foreground();
    }
}

/// Watches the foreground window on the UI thread, which owns every note window (startup).
/// Also inspects the current foreground window immediately so `desk = 1` notes restored onto
/// an already-focused empty desktop at boot are not forced behind a raised desktop.
pub fn start(app: &AppHandle) {
    let started = app.run_on_main_thread(|| {
        let fg_hook = unsafe {
            SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, None, Some(foreground_changed), 0, 0, WINEVENT_OUTOFCONTEXT)
        };
        if fg_hook.is_invalid() {
            log::warn!("desktop pin: foreground tracking could not start; pinned notes stay behind other windows");
        }
        let unmin_hook = unsafe {
            SetWinEventHook(EVENT_SYSTEM_MINIMIZEEND, EVENT_SYSTEM_MINIMIZEEND, None, Some(minimize_ended), 0, 0, WINEVENT_OUTOFCONTEXT)
        };
        if unmin_hook.is_invalid() {
            log::warn!("desktop pin: unminimize tracking could not start");
        }
        sync_current_foreground();
    });
    if let Err(error) = started {
        log::warn!("desktop pin: {error}");
    }
}

/// Re-checks the current foreground window on the UI thread (e.g. after session unlock).
pub(crate) fn sync_foreground(app: &AppHandle) {
    if let Err(error) = app.run_on_main_thread(sync_current_foreground) {
        log::warn!("desktop pin sync: {error}");
    }
}

/// Applies the saved pin state to an open note window.
pub(crate) fn apply(app: &AppHandle, id: i64, pinned: bool) -> AppResult<()> {
    let Some(window) = app.get_webview_window(&crate::stickies::label(id)) else { return Ok(()) };
    app.run_on_main_thread(move || {
        let result = if pinned {
            // The database already dropped "always on top"; make the window agree first.
            window.set_always_on_top(false).map_err(AppError::from).and_then(|()| pin(&window))
        } else {
            release(&window)
        };
        if let Err(error) = result {
            log::warn!("desktop pin {}: {error}", window.label());
        }
    })?;
    Ok(())
}

fn set_pinned(app: &AppHandle, id: i64, pinned: bool) -> AppResult<()> {
    {
        let _storage = crate::storage::lock();
        crate::lifecycle::ensure_available()?;
        if !notes::set_desk(&*app.state::<AppState>().pool.get()?, id, pinned)? {
            return Err(AppError::Other(crate::i18n::t("err.noteNotFound")));
        }
    }
    apply(app, id, pinned)?;
    let _ = app.emit("note://changed", serde_json::json!({ "id": id }));
    Ok(())
}

/// Pins a note to the desktop (the note's magnet button or menu item).
#[tauri::command]
pub async fn note_desk_attach(app: AppHandle, id: i64) -> AppResult<()> {
    set_pinned(&app, id, true)
}

/// Makes a pinned note an ordinary window again (the same button, pressed).
#[tauri::command]
pub async fn note_desk_detach(app: AppHandle, id: i64) -> AppResult<()> {
    set_pinned(&app, id, false)
}

/// Unpins every pinned note (tray menu). Every note is attempted; the first failure is reported.
pub fn detach_all(app: &AppHandle) -> AppResult<usize> {
    let ids: Vec<i64> = notes::desk_windows(&*app.state::<AppState>().pool.get()?)?.iter().map(|n| n.id).collect();
    let mut failure = None;
    for id in &ids {
        if let Err(error) = set_pinned(app, *id, false) {
            log::warn!("unpin desktop note {id}: {error}");
            failure.get_or_insert(error);
        }
    }
    failure.map_or(Ok(ids.len()), Err)
}

/// Kept off the tray event handler, like every other tray action that touches windows.
pub fn spawn_detach_all(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(error) = detach_all(&app) {
            log::warn!("unpin desktop notes: {error}");
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_raises_only_when_not_covered_by_normal_windows() {
        // Show Desktop (Win+D) or empty desktop: no normal windows above the desktop.
        assert_eq!(shift("WorkerW", false, false, false), Shift::Raise);
        assert_eq!(shift("Progman", false, false, false), Shift::Raise);
        // Clicking or right-clicking exposed wallpaper while normal app windows remain open
        // above the desktop must NOT promote pinned notes to HWND_TOPMOST.
        assert_eq!(shift("WorkerW", false, false, true), Shift::Lower);
        assert_eq!(shift("Progman", false, false, true), Shift::Lower);

        assert_eq!(shift("Chrome_WidgetWin_1", false, false, false), Shift::Lower);
        assert_eq!(shift("Shell_TrayWnd", false, false, false), Shift::Lower);
        // Editing a pinned note keeps the current state; the library or an ordinary note
        // of this app counts as "another window".
        assert_eq!(shift("Tauri Window", true, true, false), Shift::Keep);
        assert_eq!(shift("Tauri Window", true, true, true), Shift::Keep);
        assert_eq!(shift("Tauri Window", true, false, false), Shift::Lower);
        assert!(initial_raised(Shift::Raise));
        assert!(!initial_raised(Shift::Lower));
        assert!(!initial_raised(Shift::Keep));
    }

    #[test]
    fn window_candidate_filters_non_covering_windows() {
        let base = WindowCandidate {
            visible: true,
            iconic: false,
            cloaked: false,
            topmost: false,
            noactivate_tool: false,
            click_through: false,
            empty_rect: false,
            pinned: false,
            class: "CabinetWClass",
        };
        assert!(base.covers_desktop());
        assert!(!WindowCandidate { visible: false, ..base }.covers_desktop());
        assert!(!WindowCandidate { iconic: true, ..base }.covers_desktop());
        assert!(!WindowCandidate { cloaked: true, ..base }.covers_desktop());
        assert!(!WindowCandidate { topmost: true, ..base }.covers_desktop());
        assert!(!WindowCandidate { noactivate_tool: true, ..base }.covers_desktop());
        assert!(!WindowCandidate { click_through: true, ..base }.covers_desktop());
        assert!(!WindowCandidate { empty_rect: true, ..base }.covers_desktop());
        assert!(!WindowCandidate { pinned: true, ..base }.covers_desktop());
        assert!(!WindowCandidate { class: "WorkerW", ..base }.covers_desktop());
        assert!(!WindowCandidate { class: "Progman", ..base }.covers_desktop());
        assert!(!WindowCandidate { class: "Shell_TrayWnd", ..base }.covers_desktop());
        assert!(!WindowCandidate { class: "Shell_SecondaryTrayWnd", ..base }.covers_desktop());
    }

    #[test]
    fn z_order_probe_detects_normal_windows_above_desktop() {
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, SW_HIDE, WS_POPUP, WS_VISIBLE,
        };
        use windows::core::w;

        struct TestWindow(HWND);
        impl TestWindow {
            fn new(ex: windows::Win32::UI::WindowsAndMessaging::WINDOW_EX_STYLE, x: i32, w: i32, h: i32) -> Self {
                Self(unsafe {
                    CreateWindowExW(
                        ex,
                        w!("STATIC"),
                        w!("PebbleNote z-probe test"),
                        WS_POPUP | WS_VISIBLE,
                        x,
                        -30000,
                        w,
                        h,
                        None,
                        None,
                        None,
                        None,
                    )
                }
                .unwrap())
            }
        }
        impl Drop for TestWindow {
            fn drop(&mut self) {
                let _ = unsafe { DestroyWindow(self.0) };
            }
        }

        let keep = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;
        // Stack from top to bottom inside the test bracket:
        //   top_guard -> helper -> normal_app -> fake_desktop
        let fake_desktop = TestWindow::new(WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW, -30000, 200, 160);
        let normal_app = TestWindow::new(WS_EX_NOACTIVATE, -29600, 200, 160);
        let helper = TestWindow::new(WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW, -29200, 16, 16);
        let top_guard = TestWindow::new(WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW, -28800, 16, 16);

        unsafe {
            // Place them deterministically in order: top_guard above helper above normal_app above fake_desktop.
            SetWindowPos(helper.0, Some(top_guard.0), 0, 0, 0, 0, keep).unwrap();
            SetWindowPos(normal_app.0, Some(helper.0), 0, 0, 0, 0, keep).unwrap();
            SetWindowPos(fake_desktop.0, Some(normal_app.0), 0, 0, 0, 0, keep).unwrap();
        }

        assert!(
            has_normal_window_above_until(fake_desktop.0, Some(top_guard.0)),
            "visible normal app above desktop must count as covering"
        );

        // Simulate Win+D raising the desktop above normal_app.
        unsafe {
            SetWindowPos(fake_desktop.0, Some(helper.0), 0, 0, 0, 0, keep).unwrap();
        }
        assert!(
            !has_normal_window_above_until(fake_desktop.0, Some(top_guard.0)),
            "only a non-activating tool helper sits above fake_desktop, so desktop is not covered"
        );

        // Move fake_desktop back below normal_app, then hide normal_app -> no longer covering.
        unsafe {
            SetWindowPos(fake_desktop.0, Some(normal_app.0), 0, 0, 0, 0, keep).unwrap();
            let _ = ShowWindow(normal_app.0, SW_HIDE);
        }
        assert!(
            !has_normal_window_above_until(fake_desktop.0, Some(top_guard.0)),
            "hidden normal app above desktop must not count as covering"
        );

        // Show normal_app again, but pin it -> pinned notes do not count as covering windows.
        unsafe {
            let _ = ShowWindow(normal_app.0, SW_SHOWNOACTIVATE);
            SetWindowPos(normal_app.0, Some(helper.0), 0, 0, 0, 0, keep).unwrap();
            SetWindowPos(fake_desktop.0, Some(normal_app.0), 0, 0, 0, 0, keep).unwrap();
        }
        PINNED.with(|w| w.borrow_mut().insert(normal_app.0.0 as isize));
        let covered_when_pinned = has_normal_window_above_until(fake_desktop.0, Some(top_guard.0));
        PINNED.with(|w| w.borrow_mut().remove(&(normal_app.0.0 as isize)));
        assert!(!covered_when_pinned, "pinned notes must not count as covering windows");
    }

    #[test]
    fn a_pinned_window_stays_at_the_bottom_until_the_desktop_is_in_front() {
        use windows::Win32::UI::WindowsAndMessaging::{CreateWindowExW, DestroyWindow, WS_POPUP, WS_VISIBLE};
        use windows::core::w;

        // Off-screen, non-activating test windows; no user window or input is touched.
        struct TestWindow(HWND);
        impl TestWindow {
            fn new_with_ex(ex: windows::Win32::UI::WindowsAndMessaging::WINDOW_EX_STYLE, x: i32) -> Self {
                Self(unsafe {
                    CreateWindowExW(
                        ex,
                        w!("STATIC"),
                        w!("PebbleNote pin test"),
                        WS_POPUP | WS_VISIBLE,
                        x,
                        -30000,
                        200,
                        160,
                        None,
                        None,
                        None,
                        None,
                    )
                }
                .unwrap())
            }
            fn new(x: i32) -> Self {
                Self::new_with_ex(WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW, x)
            }
        }
        impl Drop for TestWindow {
            fn drop(&mut self) {
                let _ = unsafe { DestroyWindow(self.0) };
            }
        }
        /// `upper` is somewhere above `lower` in the window stack.
        fn above(upper: HWND, lower: HWND) -> bool {
            let mut next = unsafe { GetWindow(upper, GW_HWNDNEXT) }.ok();
            for _ in 0..4096 {
                match next {
                    Some(hwnd) if hwnd == lower => return true,
                    Some(hwnd) => next = unsafe { GetWindow(hwnd, GW_HWNDNEXT) }.ok(),
                    None => return false,
                }
            }
            false
        }
        fn topmost(hwnd: HWND) -> bool {
            let style = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } as u32;
            style & WS_EX_TOPMOST.0 != 0
        }
        let keep = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;

        let note = TestWindow::new(-30000);
        let other = TestWindow::new(-29000);
        let aot = TestWindow::new_with_ex(WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST, -28000);
        RAISED.store(false, Ordering::SeqCst);
        pin_hwnd(note.0).unwrap();
        assert!(is_pinned(note.0));
        assert!(above(other.0, note.0), "pinning sends the note below other windows");
        unsafe { SetWindowPos(note.0, Some(HWND_TOP), 0, 0, 0, 0, keep) }.unwrap();
        assert!(above(other.0, note.0), "a request to come to the front is turned into the bottom");
        unsafe { SetWindowPos(note.0, None, -30000, -29000, 220, 180, SWP_NOACTIVATE | SWP_NOZORDER) }.unwrap();
        assert!(above(other.0, note.0), "moving or resizing keeps it at the bottom");

        set_raised(true);
        assert!(topmost(note.0) && above(note.0, other.0), "the desktop in front brings the note forward");
        assert!(above(aot.0, note.0), "always-on-top windows stay above a raised desktop note");
        set_raised(false);
        assert!(!topmost(note.0) && above(other.0, note.0), "another window sends it back down");

        assert!(release_hwnd(note.0));
        assert!(!is_pinned(note.0) && above(note.0, other.0), "unpinning brings the note to the front");
        unsafe { SetWindowPos(other.0, Some(HWND_TOP), 0, 0, 0, 0, keep) }.unwrap();
        assert!(above(other.0, note.0), "an unpinned note is ordered like any window");
        assert!(!release_hwnd(note.0), "releasing twice is a no-op");

        pin_hwnd(note.0).unwrap();
        let handle = note.0;
        drop(note);
        assert!(!is_pinned(handle), "a destroyed window leaves the registry");
    }
}
