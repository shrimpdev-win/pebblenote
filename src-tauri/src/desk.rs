//! Notes pinned to the desktop (PRD F4-24, BK-10).
//!
//! A pinned note is the ordinary, editable `note-{id}` window kept at the bottom of the window
//! stack: every other window covers it, and it shows wherever the desktop shows. While the
//! desktop itself is the foreground window (a click on the wallpaper, Win+D) the pinned notes
//! come forward, and they go back down as soon as another window is activated.
//!
//! Nothing here depends on Explorer's window layout: the note stays a top-level window of this
//! process, so an Explorer restart, a wallpaper change or a display change leaves it alone.
//! Only the class name of the foreground window is read, to tell "the desktop" from "an app".

use std::cell::RefCell;
use std::collections::BTreeSet;
use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::Threading::GetCurrentProcessId;
use windows::Win32::UI::Accessibility::{HWINEVENTHOOK, SetWinEventHook};
use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
use windows::Win32::UI::WindowsAndMessaging::{
    EVENT_SYSTEM_FOREGROUND, GA_ROOT, GetAncestor, GetClassNameW, GetForegroundWindow, GetWindowThreadProcessId,
    HWND_BOTTOM, HWND_NOTOPMOST, HWND_TOP, HWND_TOPMOST, IsIconic, SW_SHOWNOACTIVATE, SWP_NOACTIVATE, SWP_NOMOVE,
    SWP_NOSIZE, SWP_NOZORDER, SetWindowPos, ShowWindow, WINDOWPOS, WINEVENT_OUTOFCONTEXT, WM_NCDESTROY,
    WM_WINDOWPOSCHANGING,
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

/// Puts a pinned window where the current state wants it, without moving or activating it.
fn place(hwnd: HWND) {
    let keep = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;
    unsafe {
        if RAISED.load(Ordering::SeqCst) {
            // "Show desktop" hides ordinary windows; only the topmost band stays in front.
            if IsIconic(hwnd).as_bool() {
                let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            }
            let _ = SetWindowPos(hwnd, Some(HWND_TOPMOST), 0, 0, 0, 0, keep);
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

/// What a new foreground window means for the pinned notes.
fn shift(class: &str, own_process: bool, pinned: bool) -> Shift {
    match class {
        // Explorer's desktop: the icon view lives in one of these on every Windows version.
        "WorkerW" | "Progman" => Shift::Raise,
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

fn inspect_foreground(hwnd: HWND) -> Shift {
    if hwnd.is_invalid() {
        return Shift::Lower;
    }
    let root = unsafe { GetAncestor(hwnd, GA_ROOT) };
    let root = if root.is_invalid() { hwnd } else { root };
    let mut buffer = [0u16; 64];
    let len = unsafe { GetClassNameW(root, &mut buffer) }.max(0) as usize;
    let class = String::from_utf16_lossy(&buffer[..len]);
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(root, Some(&mut pid)) };
    shift(&class, pid == unsafe { GetCurrentProcessId() }, is_pinned(root))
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

/// Watches the foreground window on the UI thread, which owns every note window (startup).
/// Also inspects the current foreground window immediately so `desk = 1` notes restored onto
/// an already-focused desktop at boot are not forced to `HWND_BOTTOM`.
pub fn start(app: &AppHandle) {
    let started = app.run_on_main_thread(|| {
        let hook = unsafe {
            SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, None, Some(foreground_changed), 0, 0, WINEVENT_OUTOFCONTEXT)
        };
        if hook.is_invalid() {
            log::warn!("desktop pin: foreground tracking could not start; pinned notes stay behind other windows");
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
    fn the_desktop_raises_pinned_notes_and_any_other_window_lowers_them() {
        assert_eq!(shift("WorkerW", false, false), Shift::Raise);
        assert_eq!(shift("Progman", false, false), Shift::Raise);
        assert_eq!(shift("Chrome_WidgetWin_1", false, false), Shift::Lower);
        assert_eq!(shift("Shell_TrayWnd", false, false), Shift::Lower);
        // Editing a pinned note keeps the current state; the library or an ordinary note
        // of this app counts as "another window".
        assert_eq!(shift("Tauri Window", true, true), Shift::Keep);
        assert_eq!(shift("Tauri Window", true, false), Shift::Lower);
        assert!(initial_raised(Shift::Raise));
        assert!(!initial_raised(Shift::Lower));
        assert!(!initial_raised(Shift::Keep));
    }

    #[test]
    fn a_pinned_window_stays_at_the_bottom_until_the_desktop_is_in_front() {
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, GW_HWNDNEXT, GWL_EXSTYLE, GetWindow, GetWindowLongPtrW, WS_EX_NOACTIVATE,
            WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_POPUP, WS_VISIBLE,
        };
        use windows::core::w;

        // Off-screen, non-activating test windows; no user window or input is touched.
        struct TestWindow(HWND);
        impl TestWindow {
            fn new(x: i32) -> Self {
                Self(unsafe {
                    CreateWindowExW(WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW, w!("STATIC"), w!("PebbleNote pin test"),
                        WS_POPUP | WS_VISIBLE, x, -30000, 200, 160, None, None, None, None)
                }.unwrap())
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
