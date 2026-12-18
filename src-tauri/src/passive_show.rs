//! Show through Tao while preserving the foreground window. Tao rewrites both native
//! styles before ShowWindow, so a temporary EXSTYLE bit alone would be overwritten.
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};

use tauri::WebviewWindow;
use windows::Win32::{
    Foundation::{GetLastError, HWND, LPARAM, LRESULT, SetLastError, WIN32_ERROR, WPARAM},
    System::Threading::{GetCurrentProcessId, GetCurrentThreadId},
    UI::{
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{
            GetForegroundWindow, GetWindowLongPtrW, GetWindowThreadProcessId, GWL_EXSTYLE,
            IsWindow, IsWindowVisible, SetWindowLongPtrW, SetWindowPos, ShowWindow, STYLESTRUCT,
            SW_SHOWNOACTIVATE, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
            SWP_NOZORDER, WM_NCDESTROY, WM_STYLECHANGING, WS_EX_NOACTIVATE,
        },
    },
};

use crate::error::{AppError, AppResult};

const SUBCLASS_ID: usize = 0x504e_5053;
static NEXT_SCOPE: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Copy)]
struct Scope { token: u64, depth: usize, original_noactivate: bool }

#[derive(Debug, PartialEq, Eq)]
enum Release { Nested, Restore(bool), Gone }

#[derive(Default)]
struct Scopes(BTreeMap<isize, Scope>);

impl Scopes {
    fn enter(&mut self, key: isize, token: u64, original_noactivate: bool) -> AppResult<(u64, bool)> {
        if let Some(scope) = self.0.get_mut(&key) {
            scope.depth = scope.depth.checked_add(1).ok_or_else(|| AppError::Other("passive show nesting overflow".into()))?;
            Ok((scope.token, false))
        } else {
            self.0.insert(key, Scope { token, depth: 1, original_noactivate });
            Ok((token, true))
        }
    }

    fn release(&mut self, key: isize, token: u64) -> Release {
        let Some(scope) = self.0.get_mut(&key).filter(|scope| scope.token == token) else { return Release::Gone };
        if scope.depth > 1 {
            scope.depth -= 1;
            Release::Nested
        } else {
            let original = scope.original_noactivate;
            self.0.remove(&key);
            Release::Restore(original)
        }
    }

    fn forget(&mut self, key: isize) { self.0.remove(&key); }
    fn contains(&self, key: isize) -> bool { self.0.contains_key(&key) }
}

thread_local! {
    // Native calls may dispatch messages synchronously. Never retain a RefCell
    // borrow across those calls; each HWND has its own nesting count and token.
    static SCOPES: RefCell<Scopes> = const { RefCell::new(Scopes(BTreeMap::new())) };
}

fn win32_error(operation: &str, error: WIN32_ERROR) -> AppError {
    AppError::Other(format!("passive show {operation}: Win32 {}", error.0))
}

fn ex_style(hwnd: HWND) -> AppResult<isize> {
    unsafe { SetLastError(WIN32_ERROR(0)) };
    let value = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) };
    let error = unsafe { GetLastError() };
    if value == 0 && error.0 != 0 { Err(win32_error("read style", error)) } else { Ok(value) }
}

fn set_ex_style(hwnd: HWND, value: isize) -> AppResult<()> {
    unsafe { SetLastError(WIN32_ERROR(0)) };
    let previous = unsafe { SetWindowLongPtrW(hwnd, GWL_EXSTYLE, value) };
    let error = unsafe { GetLastError() };
    if previous == 0 && error.0 != 0 { return Err(win32_error("write style", error)); }
    unsafe { SetWindowPos(hwnd, None, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED) }
        .map_err(|error| AppError::Other(format!("passive show refresh style: {error}")))
}

fn restored_style(current: isize, original_noactivate: bool) -> isize {
    let mask = WS_EX_NOACTIVATE.0 as isize;
    (current & !mask) | if original_noactivate { mask } else { 0 }
}

struct Guard { hwnd: HWND, token: u64, active: bool }

impl Guard {
    fn new(hwnd: HWND) -> AppResult<Self> {
        let mut pid = 0;
        let thread = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
        if thread != unsafe { GetCurrentThreadId() } || pid != unsafe { GetCurrentProcessId() } {
            return Err(AppError::Other("passive show must run on the owning UI thread".into()));
        }
        let style = ex_style(hwnd)?;
        let key = hwnd.0 as isize;
        let (token, outermost) = SCOPES.with(|scopes| scopes.borrow_mut().enter(
            key, NEXT_SCOPE.fetch_add(1, Ordering::Relaxed), style & WS_EX_NOACTIVATE.0 as isize != 0,
        ))?;
        let guard = Self { hwnd, token, active: true };
        if !outermost { return Ok(guard); }
        if !unsafe { SetWindowSubclass(hwnd, Some(subclass), SUBCLASS_ID, 0) }.as_bool() {
            SCOPES.with(|scopes| scopes.borrow_mut().forget(key));
            return Err(AppError::Other("could not install passive note show guard".into()));
        }
        if style & WS_EX_NOACTIVATE.0 as isize == 0
            && let Err(error) = set_ex_style(hwnd, style | WS_EX_NOACTIVATE.0 as isize) {
            // No show is attempted if installation/style preparation fails.
            if let Err(cleanup) = guard.finish() { log::warn!("passive show preparation cleanup: {cleanup}"); }
            return Err(error);
        }
        Ok(guard)
    }

    fn restore(&mut self) -> AppResult<()> {
        if !self.active { return Ok(()); }
        self.active = false;
        let release = SCOPES.with(|scopes| scopes.borrow_mut().release(self.hwnd.0 as isize, self.token));
        let Release::Restore(original) = release else { return Ok(()) };
        if !unsafe { IsWindow(Some(self.hwnd)) }.as_bool() { return Ok(()); }
        // Remove only our callback; note_snap and any other subclass remain in the chain.
        let removed = unsafe { RemoveWindowSubclass(self.hwnd, Some(subclass), SUBCLASS_ID) }.as_bool();
        // Even if removal fails, the registry no longer guards this HWND, so the
        // static callback is inert and cannot block the best-effort style restoration.
        let restored = ex_style(self.hwnd).and_then(|current| {
            let restored = restored_style(current, original);
            if current == restored { Ok(()) } else { set_ex_style(self.hwnd, restored) }
        });
        restored?;
        if !removed { return Err(AppError::Other("could not remove passive note show guard".into())); }
        Ok(())
    }

    fn finish(mut self) -> AppResult<()> { self.restore() }
}

impl Drop for Guard {
    fn drop(&mut self) {
        if let Err(error) = self.restore() { log::warn!("passive show cleanup: {error}"); }
    }
}

unsafe extern "system" fn subclass(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM, id: usize, _: usize) -> LRESULT {
    if msg == WM_NCDESTROY {
        SCOPES.with(|scopes| scopes.borrow_mut().forget(hwnd.0 as isize));
        let _ = unsafe { RemoveWindowSubclass(hwnd, Some(subclass), id) };
    }
    let result = unsafe { DefSubclassProc(hwnd, msg, wp, lp) };
    if msg == WM_STYLECHANGING && wp.0 as i32 == GWL_EXSTYLE.0 && lp.0 != 0
        && SCOPES.with(|scopes| scopes.borrow().contains(hwnd.0 as isize))
    {
        // WM_STYLECHANGING explicitly permits updating this proposed STYLESTRUCT.
        // Preserve the bit after earlier handlers, including Tao's style rewrite.
        unsafe { (*(lp.0 as *mut STYLESTRUCT)).styleNew |= WS_EX_NOACTIVATE.0 };
        return LRESULT(0);
    }
    result
}

/// Called by stickies' UI-thread presentation closure. Keep Tao's VISIBLE cache
/// accurate, then restore only the native no-activate bit without another show.
pub(crate) fn guarded<T>(window: &WebviewWindow, operation: impl FnOnce() -> AppResult<T>) -> AppResult<T> {
    let guard = Guard::new(window.hwnd()?)?;
    let result = operation();
    let restored = guard.finish();
    if let Err(error) = &restored { log::warn!("passive show restoration: {error}"); }
    let value = result?;
    restored?;
    Ok(value)
}

pub(crate) fn show(window: &WebviewWindow) -> AppResult<()> {
    guarded(window, || window.show().map_err(AppError::from))
}

/// Non-activating native fallback if `passive_show::show` (subclass or style guard) fails.
/// Ensures a restored note is never stranded invisible while still avoiding focus theft.
pub(crate) fn show_noactivate_fallback(window: &WebviewWindow) -> AppResult<()> {
    let hwnd = window.hwnd()?;
    show_hwnd_noactivate(hwnd)
}

fn show_hwnd_noactivate(hwnd: HWND) -> AppResult<()> {
    if hwnd.0.is_null() || !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
        return Err(AppError::Other("passive show fallback: invalid window handle".into()));
    }
    unsafe { let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE); }
    if unsafe { IsWindowVisible(hwnd) }.as_bool() {
        Ok(())
    } else {
        Err(AppError::Other("passive show fallback: window remained hidden".into()))
    }
}

/// Checks live native HWND validity & visibility on Windows (catches stale Tao caches).
pub(crate) fn is_visible(window: &WebviewWindow) -> bool {
    window
        .hwnd()
        .is_ok_and(|hwnd| !hwnd.0.is_null() && unsafe { IsWindow(Some(hwnd)) }.as_bool() && unsafe { IsWindowVisible(hwnd) }.as_bool())
}

pub(crate) fn is_valid_hwnd(window: &WebviewWindow) -> bool {
    window
        .hwnd()
        .is_ok_and(|hwnd| !hwnd.0.is_null() && unsafe { IsWindow(Some(hwnd)) }.as_bool())
}

/// Nonactivating SW_SHOW can still notify the target thread of activation. Only
/// native foreground ownership represents a user-facing focus change, including
/// when a Tauri notification is dispatched after the passive scope has ended.
pub(crate) fn is_foreground(window: &WebviewWindow) -> bool {
    window.hwnd().is_ok_and(|hwnd| !hwnd.0.is_null() && unsafe { GetForegroundWindow() } == hwnd)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nested_scopes_restore_the_original_bit_only_after_the_last_release() {
        let mut scopes = Scopes::default();
        assert_eq!(scopes.enter(10, 1, false).unwrap(), (1, true));
        assert_eq!(scopes.enter(10, 2, true).unwrap(), (1, false));
        assert_eq!(scopes.release(10, 1), Release::Nested);
        assert!(scopes.contains(10));
        assert_eq!(scopes.release(10, 1), Release::Restore(false));
        assert!(!scopes.contains(10));
    }

    #[test]
    fn scopes_are_independent_and_destroyed_handles_cannot_restore_replacements() {
        let mut scopes = Scopes::default();
        scopes.enter(10, 1, false).unwrap(); scopes.enter(20, 2, true).unwrap();
        scopes.forget(10);
        scopes.enter(10, 3, true).unwrap();
        assert_eq!(scopes.release(10, 1), Release::Gone);
        assert!(scopes.contains(10));
        assert_eq!(scopes.release(20, 2), Release::Restore(true));
        assert_eq!(scopes.release(10, 3), Release::Restore(true));
    }

    #[test]
    fn restoring_noactivate_preserves_unrelated_styles_changed_during_show() {
        let mask = WS_EX_NOACTIVATE.0 as isize;
        for style in [0, 0x110, 0x80000, 0x400100] {
            assert_eq!(restored_style(style | mask, false), style);
            assert_eq!(restored_style(style, true), style | mask);
        }
    }

    #[test]
    fn show_noactivate_fallback_reveals_hidden_hwnd_without_activating_and_rejects_null() {
        use windows::Win32::UI::WindowsAndMessaging::{CreateWindowExW, DestroyWindow, WS_EX_TOOLWINDOW, WS_POPUP};
        use windows::core::w;

        assert!(show_hwnd_noactivate(HWND(std::ptr::null_mut())).is_err());

        let hwnd = unsafe {
            CreateWindowExW(
                WS_EX_TOOLWINDOW,
                w!("STATIC"),
                w!("PebbleNote passive fallback test"),
                WS_POPUP, // initially hidden (no WS_VISIBLE)
                -30000,
                -30000,
                120,
                80,
                None,
                None,
                None,
                None,
            )
        }
        .unwrap();
        assert!(!unsafe { IsWindowVisible(hwnd) }.as_bool());
        show_hwnd_noactivate(hwnd).unwrap();
        assert!(unsafe { IsWindowVisible(hwnd) }.as_bool());
        assert_ne!(unsafe { GetForegroundWindow() }, hwnd);
        let _ = unsafe { DestroyWindow(hwnd) };
    }
}
