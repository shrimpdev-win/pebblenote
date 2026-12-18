//! WebView2's supported memory preference for inactive editors and hidden panels.
//!
//! Low keeps JavaScript and save/flush acknowledgements running. It is a best-effort
//! browser policy, not a memory cap, OS working-set trim, or webview suspension.
//! Restore Normal before showing/focusing a window; Low does not reset itself.

use std::sync::{Arc, Mutex, Once, OnceLock};
use std::time::{Duration, Instant};

use tauri::{Manager, WebviewWindow, WindowEvent};
use webview2_com::Microsoft::Web::WebView2::Win32::{
    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
    COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
    COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED,
    COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED,
    COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
    COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE, COREWEBVIEW2_WEB_ERROR_STATUS,
    COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED, ICoreWebView2, ICoreWebView2_19,
};
use webview2_com::{NavigationCompletedEventHandler, ProcessFailedEventHandler};
use windows::core::{BOOL, HSTRING, Interface, PWSTR};
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Com::CoTaskMemFree;
use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, IsWindow, IsWindowVisible};

/// Browser arguments for every WebView. They all share one WebView2 environment, which
/// requires identical options, so every builder must use this constant. It keeps wry's
/// defaults (no mini menu, no SmartScreen) and adds `--process-per-site`: every window loads
/// the same local site, so one renderer serves all of them instead of one per window
/// (PRD-0.2 B-04). A renderer failure is then shared too, hence `watch_process_failure`.
pub const BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --process-per-site";

/// A browser process that dies this soon after start is not restarted, to avoid a loop.
const RESTART_AFTER: Duration = Duration::from_secs(60);
const RECOVERY_WINDOW: Duration = Duration::from_secs(30);
const RECOVERY_COOLDOWN: Duration = Duration::from_millis(1000);
const RECOVERY_MAX_ATTEMPTS: usize = 3;
const NAVIGATION_RETRY_DELAY: Duration = Duration::from_millis(300);
static STARTED: OnceLock<Instant> = OnceLock::new();
static RESTARTING: Once = Once::new();

#[derive(Debug, Default)]
struct RecoveryLimiter {
    window_start: Option<Instant>,
    last_attempt: Option<Instant>,
    attempts: usize,
}

impl RecoveryLimiter {
    fn allow(&mut self, now: Instant) -> bool {
        if self.last_attempt.is_some_and(|at| now.saturating_duration_since(at) < RECOVERY_COOLDOWN) {
            return false;
        }
        if self.window_start.is_some_and(|start| now.saturating_duration_since(start) >= RECOVERY_WINDOW) {
            self.window_start = Some(now);
            self.attempts = 0;
        }
        if self.attempts >= RECOVERY_MAX_ATTEMPTS {
            return false;
        }
        self.window_start.get_or_insert(now);
        self.last_attempt = Some(now);
        self.attempts += 1;
        true
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProcessFailureAction {
    RestartBrowser,
    RecoverPage,
    Ignore,
}

fn process_failure_action(kind: COREWEBVIEW2_PROCESS_FAILED_KIND) -> ProcessFailureAction {
    if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED {
        ProcessFailureAction::RestartBrowser
    } else if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED
        || kind == COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED
        || kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE
        || kind == COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED
    {
        ProcessFailureAction::RecoverPage
    } else {
        ProcessFailureAction::Ignore
    }
}

fn should_recover_navigation(is_success: bool, status: COREWEBVIEW2_WEB_ERROR_STATUS) -> bool {
    !is_success && status != COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED
}

pub(crate) fn is_blank_source(source: &str) -> bool {
    let trimmed = source.trim();
    trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("about:blank")
        || trimmed.to_ascii_lowercase().starts_with("chrome-error://")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RecoveryTarget<'a> {
    Navigate(&'a str),
    Reload,
}

fn choose_recovery_target<'a>(current_source: &'a str, initial_url: Option<&'a str>) -> RecoveryTarget<'a> {
    if is_blank_source(current_source)
        && let Some(url) = initial_url
        && !is_blank_source(url)
    {
        return RecoveryTarget::Navigate(url);
    }
    RecoveryTarget::Reload
}

fn read_source(core: &ICoreWebView2) -> String {
    let mut raw = PWSTR::null();
    if unsafe { core.Source(&mut raw) }.is_err() || raw.is_null() {
        return String::new();
    }
    let text = unsafe { raw.to_string() }.unwrap_or_default();
    unsafe { CoTaskMemFree(Some(raw.0.cast())) };
    text
}

fn recover_core(core: &ICoreWebView2, initial_url: Option<&str>) -> windows::core::Result<()> {
    let current = read_source(core);
    match choose_recovery_target(&current, initial_url) {
        RecoveryTarget::Navigate(url) => {
            let wide = HSTRING::from(url);
            unsafe { core.Navigate(&wide) }
        }
        RecoveryTarget::Reload => unsafe { core.Reload() },
    }
}

/// Reloads or re-navigates a stuck WebView2 window on the owning UI thread.
/// When initial navigation never committed (`about:blank` / `chrome-error://`), navigates
/// directly to `fallback_url` instead of calling `Reload()` on a blank page.
pub fn recover_window(window: &WebviewWindow, fallback_url: Option<String>) {
    let label = window.label().to_owned();
    let dispatch_label = label.clone();
    if let Err(error) = window.with_webview(move |webview| {
        let result = unsafe { webview.controller().CoreWebView2() }
            .and_then(|core| recover_core(&core, fallback_url.as_deref()));
        if let Err(error) = result {
            log::warn!("WebView2 recovery failed ({label}): {error}");
        }
    }) {
        log::warn!("dispatch WebView2 recovery ({dispatch_label}): {error}");
    }
}

/// Recovers from WebView2 process failures (PRD-0.2 A-07). A dead/unresponsive renderer or
/// crashed GPU process leaves a blank or stalled window: the page is recovered with a bounded
/// cooldown/retry budget, and notes restore their text from the native journal.
/// If the browser process itself exits, no WebView can recover, so the app restarts.
pub fn watch_process_failure(window: &WebviewWindow) {
    watch_process_failure_with_url(window, None);
}

pub fn watch_process_failure_with_url(
    window: &WebviewWindow,
    initial_url: Option<Arc<Mutex<Option<String>>>>,
) {
    STARTED.get_or_init(Instant::now);
    let app = window.app_handle().clone();
    let label = window.label().to_owned();
    let dispatch_label = label.clone();
    let limiter = Arc::new(Mutex::new(RecoveryLimiter::default()));
    if let Err(error) = window.with_webview(move |webview| {
        let result = (|| -> windows::core::Result<()> {
            let core = unsafe { webview.controller().CoreWebView2()? };

            let proc_app = app.clone();
            let proc_label = label.clone();
            let proc_limiter = limiter.clone();
            let proc_url = initial_url.clone();
            let handler = ProcessFailedEventHandler::create(Box::new(move |sender, args| {
                let Some(args) = args else { return Ok(()) };
                let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                unsafe { args.ProcessFailedKind(&mut kind)? };
                log::error!("WebView2 process failed in {proc_label}: kind {}", kind.0);
                #[cfg(feature = "native-validation")]
                crate::validation::record("webview_process_failed", serde_json::json!({"label": proc_label, "kind": kind.0}));
                match process_failure_action(kind) {
                    ProcessFailureAction::RecoverPage => {
                        if proc_limiter.lock().unwrap_or_else(|e| e.into_inner()).allow(Instant::now()) {
                            if let Some(sender) = sender {
                                let target = proc_url.as_ref().and_then(|u| u.lock().unwrap_or_else(|e| e.into_inner()).clone());
                                if let Err(error) = recover_core(&sender, target.as_deref()) {
                                    log::warn!("WebView2 process recovery failed ({proc_label}): {error}");
                                }
                            }
                        } else {
                            log::warn!("WebView2 process recovery throttled ({proc_label}): kind {}", kind.0);
                        }
                    }
                    ProcessFailureAction::RestartBrowser => {
                        let app = proc_app.clone();
                        RESTARTING.call_once(move || {
                            if STARTED.get().is_some_and(|at| at.elapsed() >= RESTART_AFTER) {
                                log::error!("WebView2 browser process exited; restarting");
                                app.restart();
                            } else {
                                crate::startup::show_error(&crate::i18n::tf("startup.failed", &[
                                    ("e", &"WebView2 stopped right after start"),
                                    ("data", &app.state::<crate::state::AppState>().paths.root.display()),
                                    ("logs", &app.state::<crate::state::AppState>().paths.logs.display()),
                                ]));
                                std::process::exit(1);
                            }
                        });
                    }
                    ProcessFailureAction::Ignore => {}
                }
                Ok(())
            }));
            let mut token = 0i64;
            unsafe { core.add_ProcessFailed(&handler, &mut token)? };

            let nav_app = app.clone();
            let nav_label = label.clone();
            let nav_limiter = limiter.clone();
            let nav_url = initial_url;
            let nav_handler = NavigationCompletedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut is_success = BOOL(1);
                let mut status = COREWEBVIEW2_WEB_ERROR_STATUS::default();
                unsafe {
                    args.IsSuccess(&mut is_success)?;
                    args.WebErrorStatus(&mut status)?;
                }
                if should_recover_navigation(is_success.as_bool(), status) {
                    log::warn!("WebView2 navigation failed in {nav_label}: status {}", status.0);
                    if nav_limiter.lock().unwrap_or_else(|e| e.into_inner()).allow(Instant::now()) {
                        let app = nav_app.clone();
                        let label = nav_label.clone();
                        let target = nav_url.as_ref().and_then(|u| u.lock().unwrap_or_else(|e| e.into_inner()).clone());
                        tauri::async_runtime::spawn(async move {
                            let _ = tauri::async_runtime::spawn_blocking(|| {
                                std::thread::sleep(NAVIGATION_RETRY_DELAY);
                            }).await;
                            if let Some(window) = app.get_webview_window(&label) {
                                recover_window(&window, target);
                            }
                        });
                    } else {
                        log::warn!("WebView2 navigation recovery throttled ({nav_label}): status {}", status.0);
                    }
                }
                Ok(())
            }));
            let mut nav_token = 0i64;
            unsafe { core.add_NavigationCompleted(&nav_handler, &mut nav_token) }
        })();
        if let Err(error) = result {
            log::warn!("WebView2 failure handler unavailable ({label}): {error}");
        }
    }) {
        log::warn!("dispatch WebView2 failure handler ({dispatch_label}): {error}");
    }
}

static WARNED: Once = Once::new();
static VISIBILITY_WARNED: Once = Once::new();
static ACTIVITY_WARNED: Once = Once::new();

#[derive(Clone, Copy)]
enum MemoryRequest {
    Explicit(bool),
    Refresh,
}

#[derive(Clone, Copy)]
struct NativeActivity {
    visible: bool,
    foreground: bool,
    observed: bool,
}

struct MemoryDecision {
    active: bool,
    #[cfg(any(test, feature = "native-validation"))]
    activity: Option<NativeActivity>,
    error: Option<String>,
}

impl MemoryRequest {
    fn resolve(self, activity: impl FnOnce() -> Result<NativeActivity, String>) -> MemoryDecision {
        match self {
            Self::Explicit(true) => MemoryDecision {
                active: true,
                #[cfg(any(test, feature = "native-validation"))]
                activity: None,
                error: None,
            },
            Self::Explicit(false) | Self::Refresh => match activity() {
                Ok(activity) => MemoryDecision {
                    // A visible Low window needs a reliable future activation
                    // signal. If installation/posting failed, keep it Normal.
                    active: activity.visible && (!activity.observed || (matches!(self, Self::Refresh) && activity.foreground)),
                    #[cfg(any(test, feature = "native-validation"))]
                    activity: Some(activity),
                    error: (activity.visible && !activity.observed).then(|| "native activation observer unavailable".into()),
                },
                // A failed optimization must not leave an editor in Low when its
                // real activity cannot be determined. Explicit hide/Low still works.
                Err(error) => MemoryDecision {
                    active: true,
                    #[cfg(any(test, feature = "native-validation"))]
                    activity: None,
                    error: Some(error),
                },
            },
        }
    }
}

/// Read only from the with_webview UI-thread closure, after earlier show/focus work.
/// The controller's ParentWindow is Wry's child container, not Tauri's native HWND.
fn native_activity(window: &WebviewWindow) -> Result<NativeActivity, String> {
    let hwnd = window.hwnd().map_err(|error| error.to_string())?;
    native_activity_at(hwnd)
}

fn native_activity_at(hwnd: HWND) -> Result<NativeActivity, String> {
    if hwnd.0.is_null() || !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
        return Err("native window handle is no longer valid".into());
    }
    Ok(NativeActivity {
        visible: unsafe { IsWindowVisible(hwnd) }.as_bool(),
        // NULL is a documented foreground transition, not a failed native query.
        foreground: unsafe { GetForegroundWindow() } == hwnd,
        observed: crate::native_activity::healthy(hwnd),
    })
}

fn apply_memory(label: &str, request: MemoryRequest, decision: MemoryDecision, apply: impl FnOnce(bool) -> windows::core::Result<()>) {
    let active = decision.active;
    if let Some(error) = &decision.error {
        ACTIVITY_WARNED.call_once(|| log::warn!("WebView2 native activity unavailable ({label}); keeping Normal: {error}"));
    }
    let result = apply(active);
    #[cfg(feature = "native-validation")]
    crate::validation::record("webview_memory_target", serde_json::json!({
        "label": label, "level": if active { "normal" } else { "low" }, "stage": "controller",
        "request": match request { MemoryRequest::Explicit(true) => "normal", MemoryRequest::Explicit(false) => "low", MemoryRequest::Refresh => "refresh" },
        "nativeVisible": decision.activity.map(|activity| activity.visible),
        "nativeForeground": decision.activity.map(|activity| activity.foreground),
        "activityError": decision.error,
        "succeeded": result.is_ok(),
        "errorCode": result.as_ref().err().map(|error| error.code().0)
    }));
    #[cfg(not(feature = "native-validation"))]
    let _ = request;
    if let Err(error) = result {
        WARNED.call_once(|| log::warn!("WebView2 memory preference unavailable ({label}): {error}"));
    }
}

fn apply_level(memory: &ICoreWebView2_19, active: bool) -> windows::core::Result<()> {
    let level = if active { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL } else { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW };
    unsafe { memory.SetMemoryUsageTargetLevel(level) }
}

/// Owning UI-thread subclass dispatch only. The observer validates its live
/// HWND/token before calling; no Tauri registry/dispatcher is entered, including
/// when COM runs a nested message pump during another native window operation.
pub(crate) fn refresh_native(hwnd: HWND, label: &str, memory: &ICoreWebView2_19) {
    let request = MemoryRequest::Refresh;
    let decision = request.resolve(|| native_activity_at(hwnd));
    apply_memory(label, request, decision, |active| apply_level(memory, active));
}

/// Synchronize the flyout's controller with its native window visibility.
/// Tauri's WebviewWindow::hide/show only updates the parent HWND. This does not
/// suspend JavaScript; it lets WebView2 avoid rendering a genuinely hidden page.
/// Keep this separate from focus-based Low/Normal: an unfocused window can be visible.
pub fn controller_visibility(window: &WebviewWindow, visible: bool) {
    let label = window.label().to_owned();
    let dispatch_label = label.clone();
    if let Err(error) = window.with_webview(move |webview| {
        let result = unsafe { webview.controller().SetIsVisible(visible) };
        #[cfg(feature = "native-validation")]
        crate::validation::record("webview_controller_visibility", serde_json::json!({
            "label": label, "visible": visible, "stage": "controller",
            "succeeded": result.is_ok(),
            "errorCode": result.as_ref().err().map(|error| error.code().0)
        }));
        if let Err(error) = result {
            // Visibility is an optimization. Continue the existing native-window
            // show/hide path even if the controller rejects this request.
            VISIBILITY_WARNED.call_once(|| log::warn!("WebView2 visibility unavailable ({label}): {error}"));
        }
    }) {
        #[cfg(feature = "native-validation")]
        crate::validation::record("webview_controller_visibility", serde_json::json!({
            "label": dispatch_label, "visible": visible, "stage": "dispatch",
            "succeeded": false, "errorCode": null, "error": error.to_string()
        }));
        VISIBILITY_WARNED.call_once(|| log::warn!("dispatch WebView2 visibility ({dispatch_label}): {error}"));
    }
}

fn set(window: &WebviewWindow, request: MemoryRequest) {
    let label = window.label().to_owned();
    #[cfg(feature = "native-validation")]
    let dispatch_label = label.clone();
    let activity_window = (!matches!(request, MemoryRequest::Explicit(true))).then(|| window.clone());
    // Tauri dispatches this closure onto the owning UI thread. Calls made before
    // show/set_focus use that same dispatch queue, so the preference is restored
    // before those operations without blocking a worker on another mutex.
    if let Err(error) = window.with_webview(move |webview| {
        // Focused events include WebView2 GotFocus/LostFocus, which can disagree
        // with the native foreground. Resolve current activity here, not when a
        // possibly delayed event was dispatched, so stale booleans cannot win.
        let decision = request.resolve(|| {
            activity_window.as_ref().ok_or_else(|| "native activity window is unavailable".into())
                .and_then(native_activity)
        });
        apply_memory(&label, request, decision, |active| {
            // The controller and queried interface are used only on their UI thread.
            let core = unsafe { webview.controller().CoreWebView2()? };
            let memory: ICoreWebView2_19 = core.cast()?;
            apply_level(&memory, active)
        });
    }) {
        #[cfg(feature = "native-validation")]
        crate::validation::record("webview_memory_target", serde_json::json!({
            "label": dispatch_label, "level": null, "stage": "dispatch",
            "request": match request { MemoryRequest::Explicit(true) => "normal", MemoryRequest::Explicit(false) => "low", MemoryRequest::Refresh => "refresh" },
            "succeeded": false, "errorCode": null, "error": error.to_string()
        }));
        WARNED.call_once(|| log::warn!("dispatch WebView2 memory preference: {error}"));
    }
}

pub fn normal(window: &WebviewWindow) {
    set(window, MemoryRequest::Explicit(true));
}

pub fn low(window: &WebviewWindow) {
    set(window, MemoryRequest::Explicit(false));
}

/// For windows that stay inactive after loading (hidden flyout, desktop-attached notes):
/// Earlier PRD-0.2 B-05 observations motivated this post-load Normal-to-Low transition.
/// Low is a best-effort request: the setter returns before trimming completes and
/// guarantees neither its timing nor a memory bound.
pub fn settle_low(window: &WebviewWindow) {
    normal(window);
    low(window);
}

/// Reconcile a programmatic show that intentionally does not take focus.
pub fn refresh(window: &WebviewWindow) {
    set(window, MemoryRequest::Refresh);
}

/// Called once per newly created window. Handles user focus changes as well as
/// programmatic activation. Capture the app/label, not another owning window.
pub fn attach(window: &WebviewWindow, initially_active: bool) {
    crate::native_activity::attach(window);
    set(window, MemoryRequest::Explicit(initially_active));
    let (app, label) = (window.app_handle().clone(), window.label().to_owned());
    window.on_window_event(move |event| {
        if let WindowEvent::Focused(_) = event
            && let Some(window) = app.get_webview_window(&label) {
                refresh(&window);
            }
    });
}

/// Variant for restoring sticky notes: installs the native activity observer without
/// immediately throttling a hidden loading WebView2 to Low. The caller transitions the
/// note via `refresh()` after it is presented on screen (or `low()` if explicitly hidden).
pub fn attach_deferred_low(window: &WebviewWindow) {
    crate::native_activity::attach_with_initial_signal(window, false);
    set(window, MemoryRequest::Explicit(true));
    let (app, label) = (window.app_handle().clone(), window.label().to_owned());
    window.on_window_event(move |event| {
        if let WindowEvent::Focused(_) = event
            && let Some(window) = app.get_webview_window(&label)
            && crate::passive_show::is_visible(&window)
        {
            refresh(&window);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_show_restores_normal_without_waiting_for_activity() {
        let decision = MemoryRequest::Explicit(true).resolve(|| panic!("explicit Normal queried activity"));
        assert!(decision.active);
        assert!(decision.error.is_none());
    }

    #[test]
    fn refresh_uses_current_native_activity_for_every_queued_signal() {
        // Delayed WebView focus notifications are only triggers. The same request
        // observes whichever native state exists when its UI closure executes.
        let request = MemoryRequest::Refresh;
        for (visible, foreground, active) in [(true, false, false), (true, true, true), (false, true, false), (false, false, false)] {
            let decision = request.resolve(|| Ok(NativeActivity { visible, foreground, observed: true }));
            assert_eq!(decision.active, active);
            assert!(decision.error.is_none());
        }
    }

    #[test]
    fn unavailable_native_activity_keeps_normal_without_masking_error() {
        let decision = MemoryRequest::Refresh.resolve(|| Err("expired HWND".into()));
        assert!(decision.active);
        assert!(decision.activity.is_none());
        assert_eq!(decision.error.as_deref(), Some("expired HWND"));
    }

    #[test]
    fn observer_failure_preserves_visible_normal_but_hidden_low() {
        for request in [MemoryRequest::Refresh, MemoryRequest::Explicit(false)] {
            for visible in [false, true] {
                let decision = request.resolve(|| Ok(NativeActivity { visible, foreground: false, observed: false }));
                assert_eq!(decision.active, visible);
                assert_eq!(decision.error.is_some(), visible);
            }
        }
        let explicit = MemoryRequest::Explicit(false).resolve(|| Ok(NativeActivity { visible: true, foreground: true, observed: true }));
        assert!(!explicit.active, "working observer preserves explicit Low semantics");
    }

    #[test]
    fn process_failure_classifier_handles_renderer_frame_unresponsive_gpu_and_browser() {
        assert_eq!(
            process_failure_action(COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED),
            ProcessFailureAction::RestartBrowser
        );
        for kind in [
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
            COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED,
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE,
            COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED,
        ] {
            assert_eq!(process_failure_action(kind), ProcessFailureAction::RecoverPage);
        }
        assert_eq!(
            process_failure_action(COREWEBVIEW2_PROCESS_FAILED_KIND(999)),
            ProcessFailureAction::Ignore
        );
    }

    #[test]
    fn navigation_recovery_ignores_success_and_canceled_and_navigates_when_blank() {
        assert!(!should_recover_navigation(true, COREWEBVIEW2_WEB_ERROR_STATUS(0)));
        assert!(!should_recover_navigation(false, COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED));
        assert!(should_recover_navigation(false, COREWEBVIEW2_WEB_ERROR_STATUS(7))); // timeout

        assert_eq!(
            choose_recovery_target("about:blank", Some("http://tauri.localhost/index.html")),
            RecoveryTarget::Navigate("http://tauri.localhost/index.html")
        );
        assert_eq!(
            choose_recovery_target("", Some("http://tauri.localhost/index.html")),
            RecoveryTarget::Navigate("http://tauri.localhost/index.html")
        );
        assert_eq!(
            choose_recovery_target("chrome-error://chromewebdata/", Some("http://tauri.localhost/index.html")),
            RecoveryTarget::Navigate("http://tauri.localhost/index.html")
        );
        assert_eq!(
            choose_recovery_target("http://tauri.localhost/index.html", Some("http://tauri.localhost/index.html")),
            RecoveryTarget::Reload
        );
        assert_eq!(choose_recovery_target("about:blank", None), RecoveryTarget::Reload);
    }

    #[test]
    fn recovery_limiter_enforces_cooldown_and_window_budget() {
        let mut limiter = RecoveryLimiter::default();
        let t0 = Instant::now();
        assert!(limiter.allow(t0));
        // Cooldown suppresses rapid bursts (e.g. GPU + renderer failure together).
        assert!(!limiter.allow(t0 + Duration::from_millis(500)));
        assert!(limiter.allow(t0 + Duration::from_millis(1200)));
        assert!(limiter.allow(t0 + Duration::from_millis(2500)));
        // Budget exhausted (3 attempts within 30s).
        assert!(!limiter.allow(t0 + Duration::from_millis(5000)));
        // Window resets after 30s.
        assert!(limiter.allow(t0 + RECOVERY_WINDOW + Duration::from_secs(1)));
    }
}
