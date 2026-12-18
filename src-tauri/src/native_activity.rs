//! Observe native activation even when WebView2 already considers its editor focused.
//! A passive SW_SHOW can activate the target thread without owning the foreground;
//! its later foreground transition may deliver only WM_NCACTIVATE, not a WinEvent
//! or another WebView2 GotFocus. Query activity through an actual posted message.

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::rc::Rc;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicUsize, Ordering};

use tauri::WebviewWindow;
use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_19;
use windows::core::{Interface, w};
use windows::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, WPARAM},
    System::Threading::{GetCurrentProcessId, GetCurrentThreadId},
    UI::{
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{
            GetWindowThreadProcessId, PostMessageW, RegisterWindowMessageW,
            WM_ACTIVATE, WM_ACTIVATEAPP, WM_KILLFOCUS, WM_NCACTIVATE, WM_NCDESTROY, WM_SETFOCUS,
        },
    },
};

const SUBCLASS_ID: usize = 0x504e_4143;
static MESSAGE: OnceLock<u32> = OnceLock::new();
static NEXT_TOKEN: AtomicUsize = AtomicUsize::new(1);

struct Target { label: String, memory: ICoreWebView2_19 }

struct Slot<T> { token: usize, healthy: bool, pending: bool, target: T }

struct Registry<T>(BTreeMap<isize, Slot<T>>);

impl<T: Clone> Registry<T> {
    fn insert(&mut self, key: isize, token: usize, target: T) -> Option<Slot<T>> {
        self.0.insert(key, Slot { token, healthy: true, pending: false, target })
    }

    fn queue(&mut self, key: isize) -> Option<usize> {
        let slot = self.0.get_mut(&key).filter(|slot| slot.healthy && !slot.pending)?;
        slot.pending = true;
        Some(slot.token)
    }

    fn take(&mut self, key: isize, token: usize) -> Option<T> {
        let slot = self.0.get_mut(&key).filter(|slot| slot.token == token && slot.healthy && slot.pending)?;
        // Release pending before native/Tauri calls, so reentrant new activity
        // gets its own queued refresh rather than being lost behind this one.
        slot.pending = false;
        Some(slot.target.clone())
    }

    fn fail(&mut self, key: isize, token: usize) -> Option<T> {
        let slot = self.0.get_mut(&key).filter(|slot| slot.token == token)?;
        slot.pending = false;
        slot.healthy = false;
        Some(slot.target.clone())
    }

    fn healthy(&self, key: isize) -> bool {
        self.0.get(&key).is_some_and(|slot| slot.healthy)
    }
}

thread_local! {
    // Installed and accessed only on the HWND's owning UI thread. Never retain
    // a borrow across a native call, refresh, or COM interface release.
    // Rc cloning inside the borrow cannot call COM AddRef. COM release
    // happens only after removing the slot and releasing the registry borrow.
    static WINDOWS: RefCell<Registry<Rc<Target>>> = const { RefCell::new(Registry(BTreeMap::new())) };
}

fn is_signal(message: u32) -> bool {
    matches!(message, WM_NCACTIVATE | WM_ACTIVATE | WM_ACTIVATEAPP | WM_SETFOCUS | WM_KILLFOCUS)
}

/// Only called alongside native visibility/foreground queries on the UI thread.
pub(crate) fn healthy(hwnd: HWND) -> bool {
    WINDOWS.with(|windows| windows.borrow().healthy(hwnd.0 as isize))
}

fn refresh_current(hwnd: HWND, target: Rc<Target>) {
    // This runs only after the registry accepted the HWND's current token.
    // NCDESTROY removes the interface before handle/label reuse. No Tauri lookup
    // occurs even if COM pumps this message inside another Tauri operation.
    crate::webview_memory::refresh_native(hwnd, &target.label, &target.memory);
}

fn fail(hwnd: HWND, token: usize, reason: &str) {
    let target = WINDOWS.with(|windows| windows.borrow_mut().fail(hwnd.0 as isize, token));
    if let Some(target) = target {
        log::warn!("native activity observer unavailable ({}): {reason}; visible windows keep Normal", target.label);
        // Direct UI-thread COM/native access also makes the failure path safe
        // inside Tao's show/style handler. Unhealthy visible windows use Normal;
        // hidden windows keep Low. No window registry/dispatcher reentry occurs.
        refresh_current(hwnd, target);
    }
}

fn signal(hwnd: HWND, message: u32) {
    let token = WINDOWS.with(|windows| windows.borrow_mut().queue(hwnd.0 as isize));
    let Some(token) = token else { return };
    let result = unsafe { PostMessageW(Some(hwnd), *MESSAGE.get().expect("installed activity message"), WPARAM(token), LPARAM(0)) };
    #[cfg(feature = "native-validation")]
    crate::validation::record("webview_native_activity_post", serde_json::json!({
        "hwnd": hwnd.0 as usize, "token": token, "message": message, "succeeded": result.is_ok(),
    }));
    #[cfg(not(feature = "native-validation"))]
    let _ = message;
    if let Err(error) = result { fail(hwnd, token, &error.to_string()); }
}

fn guard_callback(hwnd: HWND, token: usize, operation: impl FnOnce()) {
    // Neither the main handler nor its fallback may unwind across Win32 FFI.
    if std::panic::catch_unwind(std::panic::AssertUnwindSafe(operation)).is_err() {
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| fail(hwnd, token, "callback panicked")));
    }
}

unsafe extern "system" fn subclass(hwnd: HWND, message: u32, wp: WPARAM, lp: LPARAM, id: usize, token: usize) -> LRESULT {
    if MESSAGE.get().is_some_and(|private| *private == message) {
        guard_callback(hwnd, token, || {
            let target = WINDOWS.with(|windows| windows.borrow_mut().take(hwnd.0 as isize, wp.0));
            if let Some(target) = target {
                #[cfg(feature = "native-validation")]
                crate::validation::record("webview_native_activity_refresh", serde_json::json!({
                    "label": target.label, "hwnd": hwnd.0 as usize, "token": wp.0,
                }));
                refresh_current(hwnd, target);
            }
        });
        return LRESULT(0);
    }
    if message == WM_NCDESTROY {
        guard_callback(hwnd, token, || {
            let removed = WINDOWS.with(|windows| windows.borrow_mut().0.remove(&(hwnd.0 as isize)));
            drop(removed);
            // Remove only this callback/ID, preserving note_snap/passive_show.
            if !unsafe { RemoveWindowSubclass(hwnd, Some(subclass), id) }.as_bool() {
                log::warn!("could not remove destroyed native activity observer");
            }
        });
    }
    // Preserve the existing message chain and return value exactly once. A Tauri
    // UI dispatch here would be synchronous; PostMessage is the real queue edge.
    let result = unsafe { DefSubclassProc(hwnd, message, wp, lp) };
    if is_signal(message) { guard_callback(hwnd, token, || signal(hwnd, message)); }
    result
}

fn install(window: &WebviewWindow, memory: ICoreWebView2_19, initial_signal: bool) -> Result<(), String> {
    let hwnd = window.hwnd().map_err(|error| error.to_string())?;
    let mut pid = 0;
    let thread = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    if thread != unsafe { GetCurrentThreadId() } || pid != unsafe { GetCurrentProcessId() } {
        return Err("native activity observer requires the owning UI thread".into());
    }
    if healthy(hwnd) { return Ok(()); }
    let message = *MESSAGE.get_or_init(|| unsafe { RegisterWindowMessageW(w!("PebbleNote.NativeActivity.Refresh.v1")) });
    if message == 0 { return Err("could not register native activity message".into()); }
    let token = NEXT_TOKEN.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |next| next.checked_add(1))
        .map_err(|_| "native activity token space exhausted".to_owned())?;
    let target = Rc::new(Target { label: window.label().to_owned(), memory });
    let previous = WINDOWS.with(|windows| windows.borrow_mut().insert(hwnd.0 as isize, token, target));
    drop(previous);
    if !unsafe { SetWindowSubclass(hwnd, Some(subclass), SUBCLASS_ID, token) }.as_bool() {
        let removed = WINDOWS.with(|windows| windows.borrow_mut().0.remove(&(hwnd.0 as isize)));
        drop(removed);
        return Err("could not install native activity observer".into());
    }
    #[cfg(feature = "native-validation")]
    crate::validation::record("webview_native_activity_installed", serde_json::json!({
        "label": window.label(), "hwnd": hwnd.0 as usize, "threadId": thread, "token": token,
    }));
    // Handle an initially active window without relying on a new focus event.
    // Loading sticky notes skip this initial hidden signal so boot hydration stays Normal.
    if initial_signal {
        signal(hwnd, 0);
    }
    Ok(())
}

pub(crate) fn attach(window: &WebviewWindow) {
    attach_with_initial_signal(window, true);
}

pub(crate) fn attach_with_initial_signal(window: &WebviewWindow, initial_signal: bool) {
    let target = window.clone();
    if let Err(error) = window.with_webview(move |webview| {
        let result = unsafe { webview.controller().CoreWebView2() }.and_then(|core| core.cast())
            .map_err(|error| error.to_string()).and_then(|memory| install(&target, memory, initial_signal));
        if let Err(error) = result {
            log::warn!("native activity observer unavailable ({}): {error}", target.label());
            // Missing registration also makes future visible refresh/Low requests
            // choose Normal. Installation failure must not strand a visible Low.
            crate::webview_memory::normal(&target);
        }
    }) {
        log::warn!("dispatch native activity observer ({}): {error}", window.label());
        crate::webview_memory::normal(window);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn activation_signals_include_native_only_foreground_transition() {
        for message in [WM_NCACTIVATE, WM_ACTIVATE, WM_ACTIVATEAPP, WM_SETFOCUS, WM_KILLFOCUS] {
            assert!(is_signal(message));
        }
        assert!(!is_signal(WM_NCDESTROY));
    }

    #[test]
    fn burst_coalesces_but_reentrant_signal_after_take_gets_another_message() {
        let mut registry = Registry(BTreeMap::new());
        let _ = registry.insert(10, 1, "note-1");
        assert_eq!(registry.queue(10), Some(1));
        assert_eq!(registry.queue(10), None);
        assert_eq!(registry.take(10, 1), Some("note-1"));
        assert_eq!(registry.queue(10), Some(1));
    }

    #[test]
    fn destroyed_and_reused_hwnd_rejects_old_queue_and_failure_tokens() {
        let mut registry = Registry(BTreeMap::new());
        let _ = registry.insert(10, 1, "old-note");
        let _ = registry.queue(10);
        let _ = registry.0.remove(&10);
        let _ = registry.insert(10, 2, "same-label-new-window");
        let _ = registry.queue(10);
        assert_eq!(registry.take(10, 1), None);
        assert_eq!(registry.fail(10, 1), None);
        assert!(registry.healthy(10));
        assert_eq!(registry.take(10, 2), Some("same-label-new-window"));
    }

    #[test]
    fn failed_post_disables_low_optimization_and_clears_pending() {
        let mut registry = Registry(BTreeMap::new());
        let _ = registry.insert(10, 1, "note-1");
        let _ = registry.queue(10);
        assert_eq!(registry.fail(10, 1), Some("note-1"));
        assert!(!registry.healthy(10));
        assert_eq!(registry.take(10, 1), None);
        assert_eq!(registry.queue(10), None);
        assert!(!registry.0[&10].pending);
    }
}
