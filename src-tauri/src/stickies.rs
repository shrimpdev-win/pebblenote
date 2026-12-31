//! Desktop sticky-note windows (PRD F4): one undecorated webview window per note.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

use crate::db::notes::{self, Geometry, NewNote, Note};
use crate::db::now_ms;
use crate::error::{AppError, AppResult};
use crate::note_snap::{MIN_W, MIN_H};
use crate::state::AppState;

const LABEL_PREFIX: &str = "note-";
const GEOMETRY_DEBOUNCE: Duration = Duration::from_millis(300);
/// Fallback pacing if a restored renderer does not become ready within the bounded wait.
const RESTORE_STEP: Duration = Duration::from_millis(150);
const RESTORE_CONCURRENCY: usize = 2;
const RESTORE_READY_TIMEOUT: Duration = Duration::from_secs(5);
/// Bounded exponential backoff for transient boot-time `open_window` / DB failures.
const RESTORE_OPEN_BACKOFFS: &[Duration] = &[
    Duration::from_millis(500),
    Duration::from_millis(1500),
    Duration::from_millis(3000),
];
/// Post-restore watchdog schedule (only runs if any `visible = 1` note stayed unshown).
/// Aligned with `Note.tsx`'s ~8.35s `note_surface_ready` backoff + boot hydration:
/// - +3s (~T=8s after 5s ready timeout): recovers missing/failed-passive-show notes without
///   interrupting in-flight frontend retries;
/// - +5s (~T=13s >= STUCK_RELOAD_AFTER 12s): reloads genuinely stuck loading pages;
/// - +13s (~T=26s >= STUCK_RECREATE_GRACE 12s after reload): recreates still-wedged hidden notes.
const WATCHDOG_CHECKS: &[Duration] = &[
    Duration::from_secs(3),
    Duration::from_secs(5),
    Duration::from_secs(13),
];
const STUCK_RELOAD_AFTER: Duration = Duration::from_secs(12);
const STUCK_RECREATE_GRACE: Duration = Duration::from_secs(12);
const EXISTING_STUCK_RECREATE_AFTER: Duration = Duration::from_secs(2);
const RECONCILE_DEBOUNCE: Duration = Duration::from_millis(500);
const MAX_RECOVERIES_PER_SLOT: u8 = 2;
/// Offset of a new note from the cursor / from the note it was spawned from.
const SPAWN_OFFSET: i32 = 24;

/// "Hide all" state (PRD F4-9): windows are hidden but each note keeps visible = 1.
static ALL_HIDDEN: AtomicBool = AtomicBool::new(false);
static RECONCILING: AtomicBool = AtomicBool::new(false);
static RESTORE_SYNC: ReconcileCoordinator = ReconcileCoordinator::new();
static SURFACE_GENERATION: AtomicU64 = AtomicU64::new(1);
static SURFACE_Z: AtomicI64 = AtomicI64::new(0);
static SURFACES: LazyLock<Mutex<HashMap<String, Arc<SurfaceSlot>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Serializes startup `restore_staggered` against asynchronous reconcile triggers
/// (`WM_DISPLAYCHANGE`, `WTS_SESSION_UNLOCK`, `presentation_error`) so `RestoreQueue`'s
/// bounded concurrency is never bypassed during initial boot restore.
struct ReconcileCoordinator {
    restoring: AtomicBool,
    reconcile_pending: AtomicBool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReconcileAttempt {
    RunNow,
    DeferredUntilRestoreFinishes,
}

impl ReconcileCoordinator {
    const fn new() -> Self {
        Self {
            restoring: AtomicBool::new(false),
            reconcile_pending: AtomicBool::new(false),
        }
    }

    fn begin_restore(&self) {
        self.restoring.store(true, Ordering::SeqCst);
    }

    fn request_reconcile(&self) -> ReconcileAttempt {
        if self.restoring.load(Ordering::SeqCst) {
            self.reconcile_pending.store(true, Ordering::SeqCst);
            // Close the race window if `end_restore` finished between load and store.
            if !self.restoring.load(Ordering::SeqCst) && self.reconcile_pending.swap(false, Ordering::SeqCst) {
                return ReconcileAttempt::RunNow;
            }
            return ReconcileAttempt::DeferredUntilRestoreFinishes;
        }
        ReconcileAttempt::RunNow
    }

    /// Ends initial restoration and returns `true` if a reconcile request was deferred.
    fn end_restore(&self) -> bool {
        self.restoring.store(false, Ordering::SeqCst);
        self.reconcile_pending.swap(false, Ordering::SeqCst)
    }
}

#[derive(Default)]
struct Presentation {
    prepared: bool,
    ready: bool,
    desired_visible: bool,
    focus_pending: bool,
    shown: bool,
    announced: bool,
    transparent: bool,
    recovery_attempts: u8,
    last_recovery: Option<Instant>,
}

impl Presentation {
    fn request(&mut self, visible: bool, focus: bool) {
        self.desired_visible = visible;
        self.focus_pending = visible && (self.focus_pending || focus);
    }

    fn may_show(&self, all_hidden: bool) -> bool {
        self.prepared && self.ready && self.desired_visible && !all_hidden
    }
}

struct SurfaceSlot {
    generation: u64,
    z: AtomicI64,
    created: Instant,
    initial_url: Arc<Mutex<Option<String>>>,
    presentation: Mutex<Presentation>,
}

impl SurfaceSlot {
    fn new(generation: u64, z: i64, presentation: Presentation) -> Arc<Self> {
        Arc::new(Self {
            generation,
            z: AtomicI64::new(z),
            created: Instant::now(),
            initial_url: Arc::new(Mutex::new(None)),
            presentation: Mutex::new(presentation),
        })
    }

    /// Whether a note that should be on screen is not. `native_visible` runs with
    /// `presentation` unlocked, for the reason given on [`Self::snapshot`].
    fn is_unshown(&self, native_visible: impl FnOnce() -> bool) -> bool {
        let (desired_visible, shown) = {
            let state = self.presentation.lock().unwrap_or_else(|e| e.into_inner());
            (state.desired_visible, state.shown)
        };
        desired_visible && (!shown || !native_visible())
    }

    /// Off the UI thread, every HWND lookup waits for the event loop to answer, and the
    /// event loop itself locks `presentation` in `queue_surface`. The lookups must therefore
    /// run with the lock released, or both threads wait for each other forever. The state may
    /// change in between, so each recovery action checks `desired_visible` again under the lock.
    fn snapshot(&self, hwnd_valid: impl FnOnce() -> bool, native_visible: impl FnOnce() -> bool) -> SurfaceSnapshot {
        let (hwnd_valid, native_visible) = (hwnd_valid(), native_visible());
        let state = self.presentation.lock().unwrap_or_else(|e| e.into_inner());
        SurfaceSnapshot {
            window_exists: true,
            hwnd_valid,
            native_visible,
            desired_visible: state.desired_visible,
            prepared: state.prepared,
            ready: state.ready,
            shown: state.shown,
            announced: state.announced,
            age: self.created.elapsed(),
            recovery_attempts: state.recovery_attempts,
            since_last_recovery: state.last_recovery.map(|at| at.elapsed()),
        }
    }
}

fn order_anchor<T>(z: i64, topmost: bool, candidates: impl IntoIterator<Item = (T, i64, bool)>) -> Option<T> {
    candidates.into_iter()
        .filter(|(_, other_z, other_topmost)| *other_z > z && *other_topmost == topmost)
        .min_by_key(|(_, other_z, _)| *other_z)
        .map(|(window, _, _)| window)
}

/// Readiness can arrive out of order. Keep the saved order among our own windows,
/// without promoting ordinary notes into the topmost band or activating them.
fn restore_surface_order(window: &WebviewWindow, slot: &Arc<SurfaceSlot>) -> AppResult<()> {
    use windows::Win32::UI::WindowsAndMessaging::{SetWindowPos, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE};
    let z = slot.z.load(Ordering::Relaxed);
    let topmost = window.is_always_on_top()?;
    let candidates: Vec<_> = SURFACES.lock().unwrap_or_else(|e| e.into_inner()).iter()
        .filter(|(_, other)| !Arc::ptr_eq(other, slot))
        .map(|(label, other)| (label.clone(), other.z.load(Ordering::Relaxed)))
        .filter(|(_, other_z)| *other_z > z)
        .collect();
    let mut visible = Vec::new();
    for (label, other_z) in candidates {
        let Some(other) = window.app_handle().get_webview_window(&label) else { continue };
        if other.is_visible()? && !other.is_minimized()? {
            let other_topmost = other.is_always_on_top()?;
            visible.push((other, other_z, other_topmost));
        }
    }
    if let Some(other) = order_anchor(z, topmost, visible) {
        unsafe { SetWindowPos(window.hwnd()?, Some(other.hwnd()?), 0, 0, 0, 0, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE) }
            .map_err(|error| AppError::Other(format!("restore note order: {error}")))?;
    }
    Ok(())
}

fn current_surface(label: &str, slot: &Arc<SurfaceSlot>) -> bool {
    SURFACES.lock().unwrap_or_else(|e| e.into_inner())
        .get(label).is_some_and(|current| Arc::ptr_eq(current, slot))
}

fn forget_surface(label: &str, slot: &Arc<SurfaceSlot>) {
    let mut registry = SURFACES.lock().unwrap_or_else(|e| e.into_inner());
    if registry.get(label).is_some_and(|current| Arc::ptr_eq(current, slot)) {
        registry.remove(label);
    }
}

/// Runs only on the owning UI thread. The registry mutex is never held across native calls.
fn reconcile_surface(window: &WebviewWindow, slot: &Arc<SurfaceSlot>, state: &mut Presentation) -> AppResult<()> {
    let all_hidden = ALL_HIDDEN.load(Ordering::Relaxed);
    if !state.may_show(all_hidden) {
        if state.shown {
            window.hide()?;
            state.shown = false;
            crate::webview_memory::low(window);
        } else if !state.desired_visible || all_hidden {
            // Explicitly hidden before first presentation: allow Low memory immediately.
            crate::webview_memory::low(window);
        }
        return Ok(());
    }
    let actually_visible = state.shown && crate::passive_show::is_visible(window);
    if !actually_visible {
        crate::webview_memory::normal(window);
        if state.focus_pending {
            if window.is_minimized().unwrap_or(false) {
                let _ = window.unminimize();
            }
            window.show()?;
        } else if let Err(error) = crate::passive_show::show(window) {
            // Preserve Tao's visibility cache when possible, but never strand a restored
            // note hidden if the passive-show subclass/style guard fails transiently.
            log::warn!("passive show {} failed ({error}); falling back to SW_SHOWNOACTIVATE", window.label());
            crate::passive_show::show_noactivate_fallback(window)?;
        }
        state.shown = true;
        if !state.focus_pending
            && let Err(error) = restore_surface_order(window, slot)
        {
            // Z-order restoration is best-effort and must never fail or hide a shown note.
            log::warn!("restore note order {}: {error}", window.label());
        }
    }
    if state.focus_pending {
        if window.is_minimized().unwrap_or(false) {
            let _ = window.unminimize();
        }
        window.set_focus()?;
        state.focus_pending = false;
    } else {
        crate::webview_memory::refresh(window);
    }
    if !state.announced {
        log::info!("note surface presented {} transparent={}", window.label(), state.transparent);
        #[cfg(feature = "native-validation")]
        crate::validation::record("note_surface_visible", serde_json::json!({
            "label": window.label(), "generation": slot.generation, "transparent": state.transparent,
        }));
        state.announced = true;
    }
    Ok(())
}

fn queue_surface(
    window: &WebviewWindow,
    slot: Arc<SurfaceSlot>,
    update: impl FnOnce(&WebviewWindow, &mut Presentation) -> AppResult<()> + Send + 'static,
    reply: Option<tauri::async_runtime::Sender<AppResult<()>>>,
) -> AppResult<()> {
    let window = window.clone();
    let app = window.app_handle().clone();
    app.run_on_main_thread(move || {
        let result = if current_surface(window.label(), &slot) {
            let mut state = slot.presentation.lock().unwrap_or_else(|e| e.into_inner());
            update(&window, &mut state).and_then(|()| reconcile_surface(&window, &slot, &mut state))
        } else {
            Err(AppError::Other("note surface belongs to an expired window".into()))
        };
        if let Err(error) = &result {
            log::warn!("note presentation {}: {error}", window.label());
            if reply.is_none()
                && current_surface(window.label(), &slot)
                && !ALL_HIDDEN.load(Ordering::Relaxed)
                && !crate::lifecycle::is_transitioning()
                && !crate::session::is_shutting_down()
            {
                let wants_visible = slot.presentation.lock().unwrap_or_else(|e| e.into_inner()).desired_visible;
                if wants_visible {
                    schedule_reconcile(window.app_handle(), "presentation_error");
                }
            }
        }
        if let Some(reply) = reply {
            let _ = reply.try_send(result);
        }
    })?;
    Ok(())
}

fn request_visibility(window: &WebviewWindow, visible: bool, focus: bool) -> AppResult<()> {
    let slot = SURFACES.lock().unwrap_or_else(|e| e.into_inner()).get(window.label()).cloned()
        .ok_or_else(|| AppError::Other("note surface is not registered".into()))?;
    queue_surface(window, slot, move |_, state| { state.request(visible, focus); Ok(()) }, None)
}

pub(crate) fn apply_webview_background(window: &WebviewWindow, color: Option<[u8; 3]>) -> AppResult<()> {
    use webview2_com::Microsoft::Web::WebView2::Win32::{COREWEBVIEW2_COLOR, ICoreWebView2Controller2};
    use windows::core::Interface;
    let color = match color {
        Some([r, g, b]) => COREWEBVIEW2_COLOR { A: 255, R: r, G: g, B: b },
        None => COREWEBVIEW2_COLOR { A: 0, R: 0, G: 0, B: 0 },
    };
    let (tx, rx) = mpsc::channel();
    // WebviewWindow::set_background_color also paints the HWND. Set only WebView2's
    // surface and return its native HRESULT; the high-level runtime setter only logs errors.
    let webview: &tauri::Webview = window.as_ref();
    webview.with_webview(move |native| {
        let result = (|| -> windows::core::Result<()> {
            let controller: ICoreWebView2Controller2 = native.controller().cast()?;
            unsafe { controller.SetDefaultBackgroundColor(color) }
        })().map_err(|error| AppError::Other(format!("note surface background: {error}")));
        let _ = tx.send(result);
    })?;
    // Wry executes with_webview inline when already on the UI thread. Never wait on UI.
    rx.try_recv().map_err(|_| AppError::Other("note surface update was not acknowledged".into()))?
}

fn apply_ready_background(
    state: &mut Presentation,
    color: Option<[u8; 3]>,
    result: AppResult<()>,
    label: &str,
) {
    match result {
        Ok(()) => {
            state.transparent = color.is_none();
        }
        Err(error) => {
            // A transient WebView2 background COM error during boot must never leave
            // `state.ready = false` and strand the note invisible.
            log::warn!("note surface background {label}: {error}; continuing with presentation");
        }
    }
    state.ready = true;
}

/// The renderer calls this after note data and theme CSS have committed, including updates.
#[tauri::command]
pub async fn note_surface_ready(window: WebviewWindow, generation: String, color: Option<[u8; 3]>) -> AppResult<()> {
    let generation = generation.parse::<u64>().map_err(|_| AppError::Other("invalid note surface generation".into()))?;
    let slot = SURFACES.lock().unwrap_or_else(|e| e.into_inner()).get(window.label()).cloned()
        .filter(|slot| slot.generation == generation)
        .ok_or_else(|| AppError::Other("note surface belongs to an expired window".into()))?;
    let (tx, mut rx) = tauri::async_runtime::channel(1);
    queue_surface(&window, slot, move |window, state| {
        #[cfg(feature = "native-validation")]
        let first_ready = !state.ready && !state.announced;
        let bg_result = apply_webview_background(window, color);
        apply_ready_background(state, color, bg_result, window.label());
        #[cfg(feature = "native-validation")]
        if first_ready {
            crate::validation::record("note_surface_ready", serde_json::json!({
                "label": window.label(), "generation": generation,
            }));
        }
        Ok(())
    }, Some(tx))?;
    rx.recv().await.ok_or_else(|| AppError::Other("note surface update was interrupted".into()))?
}

/// Delayed window work; scheduling the same key again replaces (debounces) it.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Job {
    Geometry(i64),
    FlyoutPosition,
    Reconcile,
}
type Task = Box<dyn FnOnce() + Send>;

/// One timer thread serves every note, instead of a thread per move/resize event.
static TIMER: LazyLock<Sender<(Job, Instant, Task)>> = LazyLock::new(|| {
    let (tx, rx) = mpsc::channel::<(Job, Instant, Task)>();
    std::thread::Builder::new()
        .name("note-timer".into())
        .spawn(move || {
            let mut pending: HashMap<Job, (Instant, Task)> = HashMap::new();
            loop {
                let received = match pending.values().map(|(at, _)| *at).min() {
                    Some(at) => rx.recv_timeout(at.saturating_duration_since(Instant::now())),
                    None => rx.recv().map_err(|_| RecvTimeoutError::Disconnected),
                };
                match received {
                    Ok((job, at, task)) => {
                        pending.insert(job, (at, task));
                    }
                    Err(RecvTimeoutError::Timeout) => {}
                    Err(RecvTimeoutError::Disconnected) => return,
                }
                let now = Instant::now();
                let due: Vec<Job> = pending.iter().filter(|(_, (at, _))| *at <= now).map(|(job, _)| *job).collect();
                for job in due {
                    if let Some((_, task)) = pending.remove(&job) {
                        task();
                    }
                }
            }
        })
        .expect("spawn note timer thread");
    tx
});

fn schedule(job: Job, delay: Duration, task: impl FnOnce() + Send + 'static) {
    let _ = TIMER.send((job, Instant::now() + delay, Box::new(task)));
}

/// Reuse the window timer so a flyout drag never starts a sleeping worker per event.
pub(crate) fn schedule_flyout_position(delay: Duration, task: impl FnOnce() + Send + 'static) {
    schedule(Job::FlyoutPosition, delay, task);
}

pub fn label(id: i64) -> String {
    format!("{LABEL_PREFIX}{id}")
}

fn note_windows(app: &AppHandle) -> Vec<WebviewWindow> {
    app.webview_windows()
        .into_iter()
        .filter(|(label, _)| label.starts_with(LABEL_PREFIX))
        .map(|(_, w)| w)
        .collect()
}

fn db_err(e: impl std::fmt::Display) -> AppError {
    AppError::Other(e.to_string())
}

fn retry_backoff(attempt: usize) -> Option<Duration> {
    RESTORE_OPEN_BACKOFFS.get(attempt).copied()
}

fn sleep_interruptible(duration: Duration, stop: impl Fn() -> bool) -> bool {
    let deadline = Instant::now() + duration;
    loop {
        if stop() {
            return false;
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return true;
        }
        std::thread::sleep(left.min(Duration::from_millis(50)));
    }
}

/// Only the end of the session stops note restoration for good. A storage transition
/// (closing or trashing one note, a quit that may still be cancelled) is waited out
/// by [`settled_storage`] instead, so the remaining notes still open afterwards.
fn restore_stopped() -> bool {
    crate::session::is_shutting_down()
}

/// Returns the storage guard once no transition is running, or `None` when stopped.
/// A transition starts under the storage lock, so none can begin while the guard is held.
/// The lock is released between checks because the running transition may need it.
fn settled_storage() -> Option<MutexGuard<'static, ()>> {
    settle(restore_stopped, crate::lifecycle::is_transitioning)
}

fn settle(stopped: impl Fn() -> bool, transitioning: impl Fn() -> bool) -> Option<MutexGuard<'static, ()>> {
    let mut announced = false;
    loop {
        {
            let storage = crate::storage::lock();
            if stopped() {
                return None;
            }
            if !transitioning() {
                return Some(storage);
            }
        }
        if !announced {
            announced = true;
            log::info!("note restore waiting for a storage transition to finish");
            #[cfg(feature = "native-validation")]
            crate::validation::record("restore_paused", serde_json::json!({ "reason": "storage_transition" }));
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

enum LiveVisibility {
    Visible(notes::WindowState),
    NotVisible,
    DbError,
}

fn live_visible_note(app: &AppHandle, id: i64) -> LiveVisibility {
    match app.state::<AppState>().pool.get() {
        Ok(conn) => match notes::visible_window(&conn, id) {
            Ok(Some(note)) => LiveVisibility::Visible(note),
            Ok(None) => LiveVisibility::NotVisible,
            Err(error) => {
                log::warn!("live visibility check note-{id}: {error}");
                LiveVisibility::DbError
            }
        },
        Err(error) => {
            log::warn!("live visibility pool check note-{id}: {error}");
            LiveVisibility::DbError
        }
    }
}

fn should_keep_opened_window(stopped: bool, still_visible_in_db: bool) -> bool {
    !stopped && still_visible_in_db
}

fn cleanup_if_no_longer_visible(app: &AppHandle, window: &WebviewWindow, id: i64) -> bool {
    let still_visible = matches!(live_visible_note(app, id), LiveVisibility::Visible(_));
    if !should_keep_opened_window(restore_stopped(), still_visible) {
        log::info!("cleaning up note-{id}: hidden/trashed or stopped during window creation");
        let slot = SURFACES.lock().unwrap_or_else(|e| e.into_inner()).get(window.label()).cloned();
        destroy_and_wait_gone(app, window, slot.as_ref());
        return false;
    }
    true
}

fn load_visible_windows_with_retry(app: &AppHandle) -> AppResult<Vec<notes::WindowState>> {
    let mut attempt = 0;
    loop {
        let result = (|| -> AppResult<Vec<notes::WindowState>> {
            let conn = app.state::<AppState>().pool.get()?;
            notes::visible_windows(&conn)
        })();
        match result {
            Ok(notes) => return Ok(notes),
            Err(error) => {
                let Some(delay) = retry_backoff(attempt) else {
                    return Err(error);
                };
                log::warn!("load visible notes failed (attempt {}): {error}; retrying in {}ms", attempt + 1, delay.as_millis());
                if !sleep_interruptible(delay, restore_stopped) {
                    return Ok(Vec::new());
                }
                attempt += 1;
            }
        }
    }
}

enum OpenAttempt {
    Opened(Box<WebviewWindow>),
    SkippedNotVisible,
    Stopped,
    Failed(AppError),
}

fn open_window_with_retry(app: &AppHandle, initial_note: &notes::WindowState) -> OpenAttempt {
    let mut attempt = 0;
    let mut current = *initial_note;
    loop {
        match open_window(app, &current, false) {
            Ok(window) => return OpenAttempt::Opened(Box::new(window)),
            Err(error) => {
                let Some(delay) = retry_backoff(attempt) else {
                    return OpenAttempt::Failed(error);
                };
                log::warn!(
                    "restore note {} failed (attempt {}/{}): {error}; retrying in {}ms",
                    current.id,
                    attempt + 1,
                    RESTORE_OPEN_BACKOFFS.len() + 1,
                    delay.as_millis()
                );
                if !sleep_interruptible(delay, restore_stopped) {
                    return OpenAttempt::Stopped;
                }
                let next_state = {
                    let Some(_storage) = settled_storage() else {
                        return OpenAttempt::Stopped;
                    };
                    live_visible_note(app, current.id)
                };
                match next_state {
                    LiveVisibility::Visible(fresh) => current = fresh,
                    LiveVisibility::NotVisible => return OpenAttempt::SkippedNotVisible,
                    LiveVisibility::DbError => {}
                }
                attempt += 1;
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReconcileAction {
    None,
    OpenMissing,
    RePrepare,
    PresentPrepared,
    ReloadStuck,
    RecreateStuck,
    ReclampOnly,
}

#[derive(Debug, Clone, Copy)]
struct SurfaceSnapshot {
    window_exists: bool,
    hwnd_valid: bool,
    native_visible: bool,
    desired_visible: bool,
    prepared: bool,
    ready: bool,
    shown: bool,
    announced: bool,
    age: Duration,
    recovery_attempts: u8,
    since_last_recovery: Option<Duration>,
}

fn decide_reconcile_action(s: SurfaceSnapshot, all_hidden: bool, missing_slot: bool) -> ReconcileAction {
    if all_hidden {
        return ReconcileAction::None;
    }
    if !s.window_exists {
        return ReconcileAction::OpenMissing;
    }
    if !s.hwnd_valid || missing_slot {
        return ReconcileAction::RecreateStuck;
    }
    // Never revive or manipulate a window whose close/hide path already cleared `desired_visible`.
    if !s.desired_visible {
        return ReconcileAction::None;
    }
    if s.shown && s.native_visible {
        return ReconcileAction::ReclampOnly;
    }
    if s.prepared && s.ready {
        return ReconcileAction::PresentPrepared;
    }
    if !s.prepared && s.age >= STUCK_RELOAD_AFTER {
        return ReconcileAction::RePrepare;
    }
    if !s.ready {
        if s.recovery_attempts >= 1
            && s.recovery_attempts < MAX_RECOVERIES_PER_SLOT
            && !s.announced
            && s.since_last_recovery.is_some_and(|elapsed| elapsed >= STUCK_RECREATE_GRACE)
        {
            return ReconcileAction::RecreateStuck;
        }
        if s.recovery_attempts == 0 && s.age >= STUCK_RELOAD_AFTER {
            return ReconcileAction::ReloadStuck;
        }
    }
    ReconcileAction::None
}

fn should_recreate_existing_on_open(
    hwnd_valid: bool,
    slot_present: bool,
    focus: bool,
    ready: bool,
    announced: bool,
    age: Duration,
) -> bool {
    if !hwnd_valid || !slot_present {
        return true;
    }
    focus && !ready && !announced && age >= EXISTING_STUCK_RECREATE_AFTER
}

fn destroy_and_wait_gone(app: &AppHandle, window: &WebviewWindow, slot: Option<&Arc<SurfaceSlot>>) {
    let label = window.label().to_owned();
    if let Some(slot) = slot {
        forget_surface(&label, slot);
    } else {
        SURFACES.lock().unwrap_or_else(|e| e.into_inner()).remove(&label);
    }
    let _ = window.destroy();
    let deadline = Instant::now() + Duration::from_millis(500);
    while app.get_webview_window(&label).is_some() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn has_unshown_visible_notes(app: &AppHandle) -> bool {
    if ALL_HIDDEN.load(Ordering::Relaxed) || restore_stopped() {
        return false;
    }
    let notes = match app.state::<AppState>().pool.get().map(|c| notes::visible_windows(&c)) {
        Ok(Ok(notes)) => notes,
        _ => return false,
    };
    for note in notes {
        let key = label(note.id);
        let Some(window) = app.get_webview_window(&key) else {
            return true;
        };
        let slot = SURFACES.lock().unwrap_or_else(|e| e.into_inner()).get(&key).cloned();
        let Some(slot) = slot else {
            return true;
        };
        if slot.is_unshown(|| crate::passive_show::is_visible(&window)) {
            return true;
        }
    }
    false
}

/// Schedules a debounced reconciliation pass (e.g. after `WM_DISPLAYCHANGE`,
/// `WTS_SESSION_UNLOCK`, or a background `queue_surface` presentation error).
pub(crate) fn schedule_reconcile(app: &AppHandle, reason: &'static str) {
    let app = app.clone();
    schedule(Job::Reconcile, RECONCILE_DEBOUNCE, move || {
        if RESTORE_SYNC.request_reconcile() == ReconcileAttempt::DeferredUntilRestoreFinishes {
            log::info!("reconcile ({reason}) deferred until initial note restoration completes");
            return;
        }
        tauri::async_runtime::spawn_blocking(move || {
            reconcile_open_notes(&app, reason);
        });
    });
}

fn reconcile_open_notes(app: &AppHandle, reason: &str) {
    if ALL_HIDDEN.load(Ordering::Relaxed) || restore_stopped() {
        return;
    }
    if RESTORE_SYNC.request_reconcile() == ReconcileAttempt::DeferredUntilRestoreFinishes {
        log::info!("reconcile ({reason}) deferred until initial note restoration completes");
        return;
    }
    if RECONCILING.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).is_err() {
        return;
    }
    struct Guard;
    impl Drop for Guard {
        fn drop(&mut self) {
            RECONCILING.store(false, Ordering::SeqCst);
        }
    }
    let _guard = Guard;

    let note_ids: Vec<i64> = match app.state::<AppState>().pool.get() {
        Ok(conn) => match notes::visible_windows(&conn) {
            Ok(notes) => notes.into_iter().rev().map(|n| n.id).collect(),
            Err(error) => {
                log::warn!("reconcile notes ({reason}) query: {error}");
                return;
            }
        },
        Err(error) => {
            log::warn!("reconcile notes ({reason}) pool: {error}");
            return;
        }
    };

    for id in note_ids {
        // Re-verify live DB visibility & lifecycle state under a brief storage lock before
        // acting on each note so a concurrently hidden/trashed note can never be resurrected.
        let live_note = {
            let Some(_storage) = settled_storage() else {
                return;
            };
            if ALL_HIDDEN.load(Ordering::Relaxed) {
                return;
            }
            match live_visible_note(app, id) {
                LiveVisibility::Visible(note) => note,
                LiveVisibility::NotVisible | LiveVisibility::DbError => continue,
            }
        };
        let key = label(live_note.id);
        let existing = app.get_webview_window(&key);
        let slot = SURFACES.lock().unwrap_or_else(|e| e.into_inner()).get(&key).cloned();
        let (snapshot, missing_slot) = match (&existing, &slot) {
            (None, _) => (
                SurfaceSnapshot {
                    window_exists: false,
                    hwnd_valid: false,
                    native_visible: false,
                    desired_visible: true,
                    prepared: false,
                    ready: false,
                    shown: false,
                    announced: false,
                    age: Duration::ZERO,
                    recovery_attempts: 0,
                    since_last_recovery: None,
                },
                false,
            ),
            (Some(w), None) => (
                SurfaceSnapshot {
                    window_exists: true,
                    hwnd_valid: crate::passive_show::is_valid_hwnd(w),
                    native_visible: crate::passive_show::is_visible(w),
                    desired_visible: true,
                    prepared: false,
                    ready: false,
                    shown: false,
                    announced: false,
                    age: STUCK_RELOAD_AFTER,
                    recovery_attempts: 0,
                    since_last_recovery: None,
                },
                true,
            ),
            (Some(w), Some(slot)) => (
                slot.snapshot(|| crate::passive_show::is_valid_hwnd(w), || crate::passive_show::is_visible(w)),
                false,
            ),
        };

        let action = decide_reconcile_action(snapshot, ALL_HIDDEN.load(Ordering::Relaxed), missing_slot);
        match action {
            ReconcileAction::None => {}
            ReconcileAction::ReclampOnly => {
                if let Some(w) = existing {
                    reclamp_window_if_offscreen(app, &w, &live_note);
                }
            }
            ReconcileAction::OpenMissing => {
                log::warn!("reconcile ({reason}): opening missing note {key}");
                match open_window(app, &live_note, false) {
                    Ok(window) => {
                        let _ = cleanup_if_no_longer_visible(app, &window, live_note.id);
                    }
                    Err(error) => log::warn!("reconcile ({reason}) open {key}: {error}"),
                }
            }
            ReconcileAction::RePrepare => {
                if let (Some(w), Some(slot)) = (existing, slot) {
                    log::warn!("reconcile ({reason}): re-preparing unready surface {key}");
                    let pinned = live_note.desk;
                    let _ = queue_surface(&w, slot, move |window, state| {
                        // Never override a concurrent hide/close (`desired_visible = false`).
                        if !state.desired_visible || ALL_HIDDEN.load(Ordering::Relaxed) {
                            return Ok(());
                        }
                        crate::session::install_close_guard(window);
                        if let Err(error) = crate::note_snap::install(window) {
                            log::warn!("note snapping: {error}");
                        }
                        if pinned && let Err(error) = crate::desk::pin(window) {
                            log::warn!("desktop pin: {error}");
                        }
                        state.prepared = true;
                        Ok(())
                    }, None);
                }
            }
            ReconcileAction::PresentPrepared => {
                if let (Some(w), Some(slot)) = (existing, slot) {
                    log::warn!("reconcile ({reason}): re-presenting hidden ready surface {key}");
                    reclamp_window_if_offscreen(app, &w, &live_note);
                    let _ = queue_surface(&w, slot, move |_, state| {
                        // Never resurrect a window that was hidden while this closure queued.
                        if !state.desired_visible || ALL_HIDDEN.load(Ordering::Relaxed) {
                            return Ok(());
                        }
                        state.shown = false;
                        Ok(())
                    }, None);
                }
            }
            ReconcileAction::ReloadStuck => {
                if let (Some(w), Some(slot)) = (existing, slot) {
                    log::warn!("reconcile ({reason}): reloading stuck loading note {key}");
                    {
                        let mut state = slot.presentation.lock().unwrap_or_else(|e| e.into_inner());
                        if !state.desired_visible {
                            continue;
                        }
                        state.recovery_attempts += 1;
                        state.last_recovery = Some(Instant::now());
                    }
                    let url = slot.initial_url.lock().unwrap_or_else(|e| e.into_inner()).clone();
                    crate::webview_memory::normal(&w);
                    crate::webview_memory::recover_window(&w, url);
                }
            }
            ReconcileAction::RecreateStuck => {
                if let Some(w) = existing {
                    log::warn!("reconcile ({reason}): recreating wedged hidden note {key}");
                    if let Some(ref slot) = slot {
                        let mut state = slot.presentation.lock().unwrap_or_else(|e| e.into_inner());
                        if !state.desired_visible {
                            continue;
                        }
                        state.recovery_attempts += 1;
                        state.last_recovery = Some(Instant::now());
                    }
                    destroy_and_wait_gone(app, &w, slot.as_ref());
                    let fresh = {
                        let Some(_storage) = settled_storage() else {
                            return;
                        };
                        if ALL_HIDDEN.load(Ordering::Relaxed) {
                            return;
                        }
                        live_visible_note(app, live_note.id)
                    };
                    if let LiveVisibility::Visible(fresh) = fresh {
                        match open_window(app, &fresh, false) {
                            Ok(window) => {
                                let _ = cleanup_if_no_longer_visible(app, &window, fresh.id);
                            }
                            Err(error) => log::warn!("reconcile ({reason}) recreate {key}: {error}"),
                        }
                    }
                }
            }
        }
    }
}

struct RestoreScopeGuard {
    active: bool,
}

impl RestoreScopeGuard {
    fn new() -> Self {
        Self { active: true }
    }

    fn finish(mut self) -> bool {
        self.active = false;
        RESTORE_SYNC.end_restore()
    }
}

impl Drop for RestoreScopeGuard {
    fn drop(&mut self) {
        if self.active {
            let _ = RESTORE_SYNC.end_restore();
        }
    }
}

/// Startup creates saved windows serially on a worker, topmost first, with at most
/// two surfaces waiting for readiness. Setup never waits for a note (PRD-0.2 B-08).
/// A readiness timeout returns to `RESTORE_STEP` pacing so remaining notes can open;
/// `restore_surface_order` keeps the saved stack in either policy.
pub fn restore_staggered(app: &AppHandle) -> AppResult<()> {
    let initial_notes = match app.state::<AppState>().pool.get() {
        Ok(conn) => match notes::visible_windows(&conn) {
            Ok(notes) => Some(notes),
            Err(error) => {
                log::warn!("initial visible notes query failed: {error}; retrying on restore worker");
                None
            }
        },
        Err(error) => {
            log::warn!("initial visible notes pool failed: {error}; retrying on restore worker");
            None
        }
    };
    if let Some(notes) = &initial_notes
        && let Some(z) = notes.iter().map(|note| note.z).max()
    {
        SURFACE_Z.fetch_max(z, Ordering::Relaxed);
    }
    if let Some(notes) = &initial_notes {
        log::info!("restoring {} open notes; hidden notes stay in the library", notes.len());
    }
    RESTORE_SYNC.begin_restore();
    let app = app.clone();
    if let Err(error) = std::thread::Builder::new().name("note-restore".into()).spawn(move || {
        let restore_guard = RestoreScopeGuard::new();
        let notes = match initial_notes {
            Some(notes) => notes,
            None => match load_visible_windows_with_retry(&app) {
                Ok(notes) => {
                    if let Some(z) = notes.iter().map(|note| note.z).max() {
                        SURFACE_Z.fetch_max(z, Ordering::Relaxed);
                    }
                    notes
                }
                Err(error) => {
                    log::warn!("restore notes query exhausted retries: {error}");
                    return;
                }
            },
        };
        let mut restore_queue = RestoreQueue::new();
        for note in notes.iter().rev() {
            if !restore_queue.before_open() { return; }
            // Wait out any transition, check live DB visibility briefly under storage::lock(),
            // then RELEASE before WebviewWindowBuilder::build() so already-spawned notes'
            // `note_draft_get` is never starved and concurrently hidden/trashed notes
            // are never resurrected.
            let live_note = {
                let Some(_storage) = settled_storage() else {
                    #[cfg(feature = "native-validation")]
                    crate::validation::record("restore_cancelled", serde_json::json!({ "reason": "session_shutdown_before_create", "label": label(note.id) }));
                    log::info!("note restore stopped by session shutdown");
                    return;
                };
                match live_visible_note(&app, note.id) {
                    LiveVisibility::Visible(fresh) => Some(fresh),
                    LiveVisibility::NotVisible => None,
                    LiveVisibility::DbError => Some(*note),
                }
            };
            let Some(live_note) = live_note else {
                log::info!("skipping restore for note-{}: hidden or trashed before creation", note.id);
                continue;
            };
            #[cfg(feature = "native-validation")]
            let create_started = Instant::now();
            #[cfg(feature = "native-validation")]
            crate::validation::record("restore_create_begin", serde_json::json!({
                "label": label(live_note.id), "bounded": restore_queue.bounded, "inFlight": restore_queue.pending.len(),
            }));
            let attempt = open_window_with_retry(&app, &live_note);
            #[cfg(feature = "native-validation")]
            if !matches!(attempt, OpenAttempt::SkippedNotVisible) {
                let error_text = match &attempt {
                    OpenAttempt::Failed(e) => Some(e.to_string()),
                    OpenAttempt::Stopped => Some("note restore stopped during retry".to_string()),
                    _ => None,
                };
                crate::validation::record("restore_create_end", serde_json::json!({
                    "label": label(live_note.id), "elapsedMs": create_started.elapsed().as_millis() as u64,
                    "succeeded": matches!(attempt, OpenAttempt::Opened(_)), "error": error_text,
                    "generation": SURFACES.lock().unwrap_or_else(|e| e.into_inner()).get(&label(live_note.id)).map(|slot| slot.generation),
                }));
            }
            match attempt {
                OpenAttempt::Opened(window) => {
                    if !cleanup_if_no_longer_visible(&app, &window, live_note.id) {
                        if restore_stopped() {
                            return;
                        }
                        continue;
                    }
                    if restore_queue.track(window.label()) { continue; }
                    wait_until_ready(window.label(), RESTORE_STEP);
                }
                OpenAttempt::SkippedNotVisible => {
                    log::info!("skipping restore retry for note-{}: hidden or trashed", live_note.id);
                }
                OpenAttempt::Stopped => return,
                OpenAttempt::Failed(e) => {
                    restore_queue.failed = true;
                    log::warn!("restore note {}: {e}", live_note.id);
                    if restore_stopped() {
                        return;
                    }
                }
            }
        }
        restore_queue.finish();

        // Release RESTORING guard and run one reconcile pass if a display/unlock/presentation
        // trigger arrived while initial restoration was in progress.
        let deferred_reconcile = restore_guard.finish();
        if deferred_reconcile && !ALL_HIDDEN.load(Ordering::Relaxed) && !restore_stopped() {
            log::info!("running reconcile deferred during initial note restoration");
            reconcile_open_notes(&app, "deferred_during_restore");
        }

        // Post-restore watchdog: immediate no-op when all visible notes are already shown.
        // If any note failed to open, timed out, or failed passive presentation on cold boot,
        // run bounded reconciliation passes so nothing remains stranded hidden.
        if has_unshown_visible_notes(&app) {
            log::warn!("post-restore watchdog active: some visible notes have not been presented yet");
            for &delay in WATCHDOG_CHECKS {
                if !sleep_interruptible(delay, || ALL_HIDDEN.load(Ordering::Relaxed) || restore_stopped()) {
                    return;
                }
                reconcile_open_notes(&app, "post_restore_watchdog");
                if !has_unshown_visible_notes(&app) {
                    log::info!("post-restore watchdog resolved all visible notes");
                    break;
                }
            }
        }
    }) {
        let _ = RESTORE_SYNC.end_restore();
        return Err(error.into());
    }
    Ok(())
}

fn surface_ready(label: &str) -> bool {
    let slot = SURFACES.lock().unwrap_or_else(|e| e.into_inner()).get(label).cloned();
    slot.is_some_and(|slot| slot.presentation.lock().unwrap_or_else(|e| e.into_inner()).ready)
}

/// Whether a note window can answer `note://flush`. The renderer listens for flushes before
/// it reports a ready surface, and a window is never shown before that. A window that is
/// still loading has never been visible, so it holds no edits and is not waited for.
pub(crate) fn answers_flush(label: &str) -> bool {
    let slot = SURFACES.lock().unwrap_or_else(|e| e.into_inner()).get(label).cloned();
    slot.is_none_or(|slot| {
        let state = slot.presentation.lock().unwrap_or_else(|e| e.into_inner());
        state.ready || state.announced
    })
}

fn wait_until_ready(label: &str, limit: Duration) -> bool {
    #[cfg(feature = "native-validation")]
    let started = Instant::now();
    #[cfg(feature = "native-validation")]
    crate::validation::record("restore_wait_begin", serde_json::json!({ "label": label, "mode": "step", "limitMs": limit.as_millis() as u64 }));
    let deadline = Instant::now() + limit;
    let ready = loop {
        if surface_ready(label) {
            break true;
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            break false;
        }
        std::thread::sleep(left.min(Duration::from_millis(20)));
    };
    #[cfg(feature = "native-validation")]
    crate::validation::record("restore_wait_end", serde_json::json!({ "label": label, "mode": "step", "ready": ready, "elapsedMs": started.elapsed().as_millis() as u64 }));
    ready
}

struct PendingRestore {
    label: String,
    generation: u64,
    created: Instant,
}

#[derive(Debug, PartialEq, Eq)]
enum RestoreGate { Available, Waiting, TimedOut, Cancelled }

struct RestoreQueue {
    requested: bool,
    bounded: bool,
    failed: bool,
    pending: Vec<PendingRestore>,
}

/// Validation can explicitly select the former policy for controlled comparisons.
/// Ordinary builds do not read this environment variable.
#[cfg(feature = "native-validation")]
fn validation_restore_policy(value: Option<&str>) -> Option<bool> {
    match value {
        None | Some("2") => Some(true),
        Some("legacy") => Some(false),
        _ => None,
    }
}

impl RestoreQueue {
    fn new() -> Self {
        #[cfg(feature = "native-validation")]
        let requested = {
            let value = std::env::var("PEBBLENOTE_VALIDATION_RESTORE_CONCURRENCY").ok();
            validation_restore_policy(value.as_deref()).unwrap_or_else(|| {
                log::warn!("unsupported validation restore concurrency; retaining the default limit of two");
                true
            })
        };
        #[cfg(not(feature = "native-validation"))]
        let requested = true;
        #[cfg(feature = "native-validation")]
        crate::validation::record("restore_policy", serde_json::json!({
            "concurrency": requested.then_some(RESTORE_CONCURRENCY), "stepMs": RESTORE_STEP.as_millis() as u64,
            "readyTimeoutMs": requested.then_some(RESTORE_READY_TIMEOUT.as_millis() as u64),
        }));
        Self { requested, bounded: requested, failed: false, pending: Vec::new() }
    }

    fn track(&mut self, label: &str) -> bool {
        if !self.bounded { return false; }
        let slot = SURFACES.lock().unwrap_or_else(|e| e.into_inner()).get(label).cloned();
        if let Some(slot) = slot {
            self.pending.push(PendingRestore { label: label.into(), generation: slot.generation, created: Instant::now() });
        }
        true
    }

    fn gate(&mut self, now: Instant, capacity: usize, stopped: bool) -> RestoreGate {
        if stopped { return RestoreGate::Cancelled; }
        self.pending.retain(|pending| {
            let slot = SURFACES.lock().unwrap_or_else(|e| e.into_inner()).get(&pending.label).cloned();
            let reason = match slot {
                Some(slot) if slot.generation == pending.generation => {
                    slot.presentation.lock().unwrap_or_else(|e| e.into_inner()).ready.then_some("ready")
                }
                _ => Some("destroyed_or_replaced"),
            };
            let released = reason.is_some();
            #[cfg(feature = "native-validation")]
            if released {
                crate::validation::record("restore_slot_released", serde_json::json!({
                    "label": pending.label, "generation": pending.generation, "reason": reason,
                    "elapsedMs": now.saturating_duration_since(pending.created).as_millis() as u64,
                }));
            }
            !released
        });
        if self.pending.iter().any(|pending| now.saturating_duration_since(pending.created) >= RESTORE_READY_TIMEOUT) {
            RestoreGate::TimedOut
        } else if self.pending.len() < capacity { RestoreGate::Available } else { RestoreGate::Waiting }
    }

    fn wait_for_capacity(&mut self, capacity: usize) -> bool {
        if !self.bounded { return true; }
        #[cfg(feature = "native-validation")]
        let started = Instant::now();
        #[cfg(feature = "native-validation")]
        let mut announced = false;
        loop {
            let gate = self.gate(Instant::now(), capacity, restore_stopped());
            match gate {
                RestoreGate::Available => {
                    #[cfg(feature = "native-validation")]
                    if announced { crate::validation::record("restore_wait_end", serde_json::json!({
                        "mode": "concurrency2", "inFlight": self.pending.len(), "elapsedMs": started.elapsed().as_millis() as u64,
                    })); }
                    return true;
                }
                RestoreGate::Cancelled => {
                    self.failed = true;
                    log::info!("note restore stopped by session shutdown");
                    #[cfg(feature = "native-validation")]
                    crate::validation::record("restore_cancelled", serde_json::json!({ "reason": "session_shutdown", "inFlight": self.pending.len() }));
                    return false;
                }
                RestoreGate::TimedOut => {
                    self.failed = true;
                    self.bounded = false;
                    log::warn!("note restore readiness exceeded {}ms; returning to {}ms pacing", RESTORE_READY_TIMEOUT.as_millis(), RESTORE_STEP.as_millis());
                    #[cfg(feature = "native-validation")]
                    crate::validation::record("restore_candidate_timeout", serde_json::json!({
                        "validCandidate": false, "limitMs": RESTORE_READY_TIMEOUT.as_millis() as u64,
                        "pending": self.pending.iter().map(|p| serde_json::json!({ "label": p.label, "generation": p.generation, "elapsedMs": p.created.elapsed().as_millis() as u64 })).collect::<Vec<_>>(),
                    }));
                    self.pending.clear();
                    #[cfg(feature = "native-validation")]
                    crate::validation::record("restore_candidate_fallback", serde_json::json!({ "validCandidate": false, "stepMs": RESTORE_STEP.as_millis() as u64 }));
                    return true;
                }
                RestoreGate::Waiting => {
                    #[cfg(feature = "native-validation")]
                    if !announced {
                        crate::validation::record("restore_wait_begin", serde_json::json!({
                            "mode": "concurrency2", "inFlight": self.pending.len(), "capacity": capacity,
                            "pending": self.pending.iter().map(|p| serde_json::json!({ "label": p.label, "generation": p.generation })).collect::<Vec<_>>(),
                        }));
                        announced = true;
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
            }
        }
    }

    fn before_open(&mut self) -> bool { self.wait_for_capacity(RESTORE_CONCURRENCY) }

    fn finish(&mut self) {
        if !self.wait_for_capacity(1) { return; }
        log::info!("note restore complete: limit={:?}, fallback={}, failed={}",
            self.requested.then_some(RESTORE_CONCURRENCY), self.requested && !self.bounded, self.failed);
        #[cfg(feature = "native-validation")]
        crate::validation::record("restore_complete", serde_json::json!({
            "concurrencyRequested": self.requested.then_some(RESTORE_CONCURRENCY), "validCandidate": self.requested.then_some(!self.failed && self.bounded),
            "inFlight": self.pending.len(),
        }));
    }
}

/// Opens every note that should be on the desktop ("show all").
pub fn restore_all(app: &AppHandle) -> AppResult<()> {
    let notes = notes::visible_windows(&*app.state::<AppState>().pool.get()?)?;
    if let Some(z) = notes.iter().map(|note| note.z).max() {
        SURFACE_Z.fetch_max(z, Ordering::Relaxed);
    }
    for note in notes {
        if let Err(e) = open_window(app, &note, false) {
            log::warn!("restore note {}: {e}", note.id);
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct MonitorBounds {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

fn is_position_reachable(x: i32, y: i32, monitors: &[MonitorBounds]) -> bool {
    // The grab area (top-left of the title bar) must be reachable.
    let (px, py) = (x + 40, y + 16);
    monitors.iter().any(|m| {
        px >= m.x && py >= m.y && px < m.x + m.width as i32 && py < m.y + m.height as i32
    })
}

fn resolve_placed_position(
    saved: Option<(i32, i32)>,
    monitors: &[MonitorBounds],
    primary_work_area: Option<MonitorBounds>,
    note_id: i64,
) -> Option<PhysicalPosition<i32>> {
    if let Some((x, y)) = saved
        && is_position_reachable(x, y, monitors)
    {
        return Some(PhysicalPosition::new(x, y));
    }
    let area = primary_work_area?;
    let cascade = (note_id % 8) as i32 * SPAWN_OFFSET;
    Some(PhysicalPosition::new(area.x + 80 + cascade, area.y + 80 + cascade))
}

fn resolve_reclamp_position(
    current: (i32, i32),
    saved: Option<(i32, i32)>,
    monitors: &[MonitorBounds],
    primary_work_area: Option<MonitorBounds>,
    note_id: i64,
) -> Option<PhysicalPosition<i32>> {
    if is_position_reachable(current.0, current.1, monitors) {
        return None;
    }
    resolve_placed_position(saved, monitors, primary_work_area, note_id)
}

fn monitor_topology(app: &AppHandle) -> Option<(Vec<MonitorBounds>, Option<MonitorBounds>)> {
    let monitors = app.available_monitors().ok()?;
    let bounds: Vec<MonitorBounds> = monitors
        .iter()
        .map(|m| {
            let (p, s) = (m.position(), m.size());
            MonitorBounds { x: p.x, y: p.y, width: s.width, height: s.height }
        })
        .collect();
    let primary = app
        .primary_monitor()
        .ok()
        .flatten()
        .or_else(|| monitors.into_iter().next())
        .map(|m| {
            let area = m.work_area();
            MonitorBounds {
                x: area.position.x,
                y: area.position.y,
                width: area.size.width,
                height: area.size.height,
            }
        });
    Some((bounds, primary))
}

/// Picks the saved position if it is still on a connected monitor, otherwise a spot on the
/// primary monitor's work area (PRD F4-8).
pub(crate) fn placed_position(app: &AppHandle, note: &notes::WindowState) -> Option<PhysicalPosition<i32>> {
    let (monitors, primary) = monitor_topology(app)?;
    let saved = note.x.zip(note.y);
    resolve_placed_position(saved, &monitors, primary, note.id)
}

fn reclamp_window_if_offscreen(app: &AppHandle, window: &WebviewWindow, note: &notes::WindowState) {
    if window.is_minimized().unwrap_or(false) {
        return;
    }
    let Ok(pos) = window.outer_position() else {
        return;
    };
    let Some((monitors, primary)) = monitor_topology(app) else {
        return;
    };
    if monitors.is_empty() {
        return;
    }
    if let Some(target) = resolve_reclamp_position((pos.x, pos.y), note.x.zip(note.y), &monitors, primary, note.id) {
        log::info!(
            "re-clamping off-screen note {} from ({}, {}) to ({}, {})",
            window.label(),
            pos.x,
            pos.y,
            target.x,
            target.y
        );
        if let Err(error) = window.set_position(target) {
            log::warn!("re-clamp note {}: {error}", window.label());
        }
    }
}

pub fn open(app: &AppHandle, note: &Note, focus: bool) -> AppResult<WebviewWindow> {
    open_window(app, &notes::WindowState::from(note), focus)
}

pub(crate) fn open_window(app: &AppHandle, note: &notes::WindowState, focus: bool) -> AppResult<WebviewWindow> {
    if let Some(w) = app.get_webview_window(&label(note.id)) {
        let slot = SURFACES.lock().unwrap_or_else(|e| e.into_inner()).get(w.label()).cloned();
        let hwnd_valid = crate::passive_show::is_valid_hwnd(&w);
        let (ready, announced, age) = match &slot {
            Some(slot) => {
                let state = slot.presentation.lock().unwrap_or_else(|e| e.into_inner());
                (state.ready, state.announced, slot.created.elapsed())
            }
            None => (false, false, Duration::MAX),
        };
        if should_recreate_existing_on_open(hwnd_valid, slot.is_some(), focus, ready, announced, age) {
            log::warn!(
                "recreating stuck/invalid note window {} on open (hwnd_valid={hwnd_valid}, ready={ready}, age_ms={})",
                w.label(),
                age.as_millis()
            );
            destroy_and_wait_gone(app, &w, slot.as_ref());
        } else if let Some(slot) = slot {
            reclamp_window_if_offscreen(app, &w, note);
            let visible = !ALL_HIDDEN.load(Ordering::Relaxed);
            queue_surface(&w, slot, move |window, state| {
                // Tao also calls ShowWindow when updating shadow flags on visible windows.
                if let Err(error) = crate::passive_show::guarded(window, || window.set_shadow(false).map_err(AppError::from)) {
                    log::warn!("note shadow {}: {error}", window.label());
                }
                state.request(visible, focus);
                Ok(())
            }, None)?;
            return Ok(w);
        }
    }

    let pos = placed_position(app, note);
    let visible = !ALL_HIDDEN.load(Ordering::Relaxed);
    let generation = SURFACE_GENERATION.fetch_add(1, Ordering::Relaxed);
    SURFACE_Z.fetch_max(note.z, Ordering::Relaxed);
    let slot = SurfaceSlot::new(
        generation,
        note.z,
        Presentation { desired_visible: visible, focus_pending: visible && focus, ..Default::default() },
    );
    let initial_url = slot.initial_url.clone();
    {
        use std::collections::hash_map::Entry;
        let mut registry = SURFACES.lock().unwrap_or_else(|e| e.into_inner());
        match registry.entry(label(note.id)) {
            Entry::Vacant(entry) => { entry.insert(slot.clone()); }
            Entry::Occupied(_) => return Err(AppError::Other("note window is already being prepared".into())),
        }
    }
    let captured_url = initial_url.clone();
    let mut builder = WebviewWindowBuilder::new(app, label(note.id), WebviewUrl::App("index.html".into()))
        .title(crate::i18n::t("title.note"))
        .inner_size(note.w as f64, note.h as f64)
        .min_inner_size(MIN_W, MIN_H)
        .decorations(false)
        // Keep the native WebView transparent so each note can switch its CSS surface
        // without destroying the editor window or losing its in-flight save session.
        .transparent(true)
        // Tao reserves hidden left/right/bottom frame insets for undecorated shadows.
        // Keep native bounds aligned with the visible note at every paper opacity.
        .shadow(false)
        .resizable(true)
        .skip_taskbar(true)
        .always_on_top(note.always_on_top)
        .visible(false)
        .focused(false)
        .additional_browser_args(crate::webview_memory::BROWSER_ARGS)
        // Tauri's native drop handler swallows file drops on Windows; the editor inserts
        // dropped images itself through HTML5 drag and drop (PRD-0.2 D-17).
        .disable_drag_drop_handler()
        .on_page_load(move |_, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Started {
                let url = payload.url().as_str();
                if !crate::webview_memory::is_blank_source(url) {
                    let mut guard = captured_url.lock().unwrap_or_else(|e| e.into_inner());
                    if guard.is_none() {
                        *guard = Some(url.to_owned());
                    }
                }
            }
        })
        .initialization_script(format!("Object.defineProperty(window, '__PEBBLE_NOTE_GENERATION__', {{ value: '{generation}' }});"));
    if let Some(pos) = pos {
        let scale = app
            .primary_monitor()
            .ok()
            .flatten()
            .map(|m| m.scale_factor())
            .unwrap_or(1.0);
        builder = builder.position(pos.x as f64 / scale, pos.y as f64 / scale);
    }
    let w = match builder.build() {
        Ok(window) => window,
        Err(error) => { forget_surface(&label(note.id), &slot); return Err(error.into()); }
    };
    crate::webview_memory::watch_process_failure_with_url(&w, Some(initial_url));
    attach_events(app, &w, note.id, slot.clone());
    crate::tray::apply_window_icon(app, &w);
    if visible {
        // Keep loading sticky notes at Normal memory target until presented;
        // reconcile_surface transitions unfocused notes to Low via refresh() once shown.
        crate::webview_memory::attach_deferred_low(&w);
    } else {
        crate::webview_memory::attach(&w, false);
    }
    crate::items::watch_drops(&w, note.id);
    if let Some(pos) = pos
        && let Err(error) = w.set_position(pos) {
            forget_surface(w.label(), &slot);
            let _ = w.destroy();
            return Err(error.into());
        }
    let pinned = note.desk;
    queue_surface(&w, slot, move |window, state| {
        crate::session::install_close_guard(window);
        // A failed optional snap hook must not strand a loaded note while hidden.
        if let Err(error) = crate::note_snap::install(window) { log::warn!("note snapping: {error}"); }
        // Pinned to the desktop: keep it behind other windows from its first appearance.
        if pinned && let Err(error) = crate::desk::pin(window) { log::warn!("desktop pin: {error}"); }
        state.prepared = true;
        Ok(())
    }, None)?;
    Ok(w)
}

fn attach_events(app: &AppHandle, w: &WebviewWindow, id: i64, slot: Arc<SurfaceSlot>) {
    let (app, window) = (app.clone(), w.clone());
    w.on_window_event(move |event| match event {
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => schedule_geometry_save(&app, &window, id),
        WindowEvent::Focused(true) => {
            // A nonactivating show can notify this thread of activation while a
            // different native window remains foreground. The event may also be
            // delayed; consult current HWND ownership, without presentation locks.
            let foreground = crate::passive_show::is_foreground(&window);
            #[cfg(feature = "native-validation")]
            crate::validation::record("note_focus_notification", serde_json::json!({
                "label": window.label(), "foreground": foreground,
            }));
            if foreground {
                slot.z.store(SURFACE_Z.fetch_add(1, Ordering::Relaxed) + 1, Ordering::Relaxed);
                if let Ok(conn) = app.state::<AppState>().pool.get() {
                    let _ = notes::raise(&conn, id);
                }
            }
        }
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            match crate::session::classify_note_close(&window) {
                crate::session::CloseIgnoreReason::Interactive => {
                    log::info!(
                        "ignoring Alt+F4 / system close on note-{id}; use the hide button to hide notes"
                    );
                }
                crate::session::CloseIgnoreReason::Shutdown => {
                    log::info!("ignoring close request for note-{id} during OS session shutdown");
                }
                crate::session::CloseIgnoreReason::External => {
                    log::info!("ignoring external WM_CLOSE for note-{id}; preserving open state");
                }
            }
        }
        WindowEvent::Destroyed => {
            forget_surface(window.label(), &slot);
            // Hidden, deleted or closed: the note's settings panel has nothing left to edit.
            crate::note_panel::close_for(&app, id);
        }
        _ => {}
    });
}

pub fn flush_geometry(app: &AppHandle) -> AppResult<()> {
    for window in note_windows(app) {
        if let Some(id) = window.label().strip_prefix(LABEL_PREFIX).and_then(|s| s.parse().ok()) {
            save_geometry(app, &window, id)?;
        }
    }
    Ok(())
}

/// Fast best-effort geometry flush for OS session termination (`WM_ENDSESSION` / exit).
/// Uses a short pool timeout and continues past individual window errors so the UI thread
/// never stalls during shutdown.
pub fn flush_geometry_best_effort(app: &AppHandle) {
    let Ok(conn) = app.state::<AppState>().pool.get_timeout(Duration::from_millis(200)) else {
        log::warn!("session exit stickies geometry flush: pool busy");
        return;
    };
    for window in note_windows(app) {
        if let Some(id) = window.label().strip_prefix(LABEL_PREFIX).and_then(|s| s.parse().ok())
            && let Err(error) = save_geometry_with_conn(&conn, &window, id)
        {
            log::warn!("session exit stickies geometry flush note-{id}: {error}");
        }
    }
}

fn schedule_geometry_save(app: &AppHandle, window: &WebviewWindow, id: i64) {
    let (app, window) = (app.clone(), window.clone());
    schedule(Job::Geometry(id), GEOMETRY_DEBOUNCE, move || {
        if let Err(e) = save_geometry(&app, &window, id) {
            log::warn!("save note {id} geometry: {e}");
        }
    });
}

fn save_geometry(app: &AppHandle, window: &WebviewWindow, id: i64) -> AppResult<()> {
    if window.is_minimized().unwrap_or(false) || !window.is_visible().unwrap_or(false) {
        return Ok(());
    }
    let conn = app.state::<AppState>().pool.get()?;
    save_geometry_with_conn(&conn, window, id)
}

fn save_geometry_with_conn(conn: &r2d2_sqlite::rusqlite::Connection, window: &WebviewWindow, id: i64) -> AppResult<()> {
    if window.is_minimized().unwrap_or(false) || !window.is_visible().unwrap_or(false) {
        return Ok(());
    }
    let pos = window.outer_position()?;
    let scale = window.scale_factor()?;
    let size = window.inner_size()?.to_logical::<f64>(scale);
    let monitor = window.current_monitor()?.and_then(|m| m.name().cloned());
    let g = Geometry { x: pos.x, y: pos.y, w: size.width.round() as u32, h: size.height.round() as u32 };
    notes::update_geometry(conn, id, g, monitor.as_deref())
}

/// Position for a new note of the logical `size`: next to `near` if given, otherwise at the mouse
/// cursor (or adjacent to the flyout when spawned from inside the always-on-top flyout).
fn spawn_position(app: &AppHandle, near: Option<&WebviewWindow>, size: (u32, u32), cursor: Option<(f64, f64)>, avoid_flyout: bool) -> Option<(i32, i32)> {
    if let Some(p) = near.and_then(|w| w.outer_position().ok()) {
        return Some((p.x + SPAWN_OFFSET, p.y + SPAWN_OFFSET));
    }
    let (cx, cy) = cursor.or_else(|| app.cursor_position().ok().map(|c| (c.x, c.y)))?;
    let monitor = app
        .monitor_from_point(cx, cy)
        .ok()
        .flatten()
        .or_else(|| app.primary_monitor().ok().flatten())?;
    let area = monitor.work_area();
    let scale = monitor.scale_factor();
    let (w, h) = ((f64::from(size.0) * scale) as i32, (f64::from(size.1) * scale) as i32);
    let max_x = (area.position.x + area.size.width as i32 - w).max(area.position.x);
    let max_y = (area.position.y + area.size.height as i32 - h).max(area.position.y);
    let (mut x, mut y) = (cx as i32 - SPAWN_OFFSET, cy as i32 - SPAWN_OFFSET);

    if avoid_flyout
        && let Some(flyout) = app.get_webview_window(crate::flyout::LABEL).filter(|f| f.is_visible().unwrap_or(false))
            && let (Ok(fp), Ok(fs)) = (flyout.outer_position(), flyout.outer_size()) {
                let (fx, fy, fw, fh) = (fp.x, fp.y, fs.width as i32, fs.height as i32);
                let (icx, icy) = (cx as i32, cy as i32);
                if icx >= fx && icy >= fy && icx < fx + fw && icy < fy + fh {
                    let cascade = (note_windows(app).len() % 6) as i32 * SPAWN_OFFSET;
                    x = if fx - w - SPAWN_OFFSET >= area.position.x {
                        fx - w - SPAWN_OFFSET - cascade
                    } else {
                        fx + fw + SPAWN_OFFSET + cascade
                    };
                    y = (icy - h / 3 + cascade).clamp(area.position.y, max_y);
                }
            }

    Some((x.clamp(area.position.x, max_x), y.clamp(area.position.y, max_y)))
}

pub struct Content<'a> {
    pub doc: &'a str,
    pub text: &'a str,
    pub markdown: &'a str,
    pub blobs: &'a [String],
}

/// Creates a note (optionally with content) and opens it focused (PRD F4-10, S4).
pub fn create(app: &AppHandle, near_id: Option<i64>, content: Option<Content>) -> AppResult<Note> {
    create_with_focus(app, near_id, content, true, None)
}

/// Creates a note and opens it with or without taking focus (used when spawning from the flyout
/// so the clipboard history stays open and focused).
pub fn create_with_focus(
    app: &AppHandle,
    near_id: Option<i64>,
    content: Option<Content>,
    focus: bool,
    cursor: Option<(f64, f64)>,
) -> AppResult<Note> {
    if let Some(c) = &content {
        notes::validate_content(&notes::Content { doc: c.doc, text: c.text, markdown: c.markdown, blobs: c.blobs })
            .map_err(|e| {
                log::warn!("note content rejected: {e}");
                crate::error::AppError::Other(crate::i18n::t("err.noteTooLarge"))
            })?;
    }
    let storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    if ALL_HIDDEN.load(Ordering::Relaxed) {
        set_all_hidden(app, false)?;
    }
    let near = near_id.and_then(|id| app.get_webview_window(&label(id)));
    let state = app.state::<AppState>();
    let size = notes::new_note_size(&*state.pool.get()?)?;
    let (x, y) = spawn_position(app, near.as_ref(), size, cursor, !focus).unzip();
    let mut conn = state.pool.get()?;
    let tx = conn.transaction()?;
    let at = now_ms();
    let default_color = crate::db::settings::default_note_color(&tx)?;
    let mut note = notes::create(
        &tx,
        &NewNote {
            doc: content.as_ref().map(|c| c.doc),
            content_text: content.as_ref().map_or("", |c| c.text),
            color: Some(&default_color),
            x,
            y,
            at,
            ..Default::default()
        },
    )?;
    apply_note_defaults(&tx, note.id)?;
    if let Some(c) = &content {
        let saved = notes::Content { doc: c.doc, text: c.text, markdown: c.markdown, blobs: c.blobs };
        notes::update_content(&tx, note.id, &saved, at)?;
    }
    note = notes::get(&tx, note.id)?.ok_or_else(|| db_err("note vanished"))?;
    tx.commit()?;
    drop(conn);
    open(app, &note, focus)?;
    drop(storage);
    let _ = app.emit("note://changed", serde_json::json!({ "id": note.id }));
    Ok(note)
}

fn apply_note_defaults(conn: &r2d2_sqlite::rusqlite::Connection, id: i64) -> AppResult<()> {
    let background = crate::db::settings::default_note_bg(conn)?;
    let choices = crate::db::settings::default_note_bg_choices(conn)?;
    let selected = notes::random_background(conn, background.as_ref(), &choices)?;
    notes::set_background_with_choices(conn, id, selected.as_ref(), &choices)?;
    notes::set_opacity(conn, id, crate::db::settings::default_note_opacity(conn)?)?;
    notes::set_transparency(conn, id, crate::db::settings::default_note_transparent(conn)?)
}

/// Destroys a note's editor window without changing its saved visibility. Callers have
/// already flushed the editor (hide, trash).
pub(crate) fn close_window(app: &AppHandle, id: i64) -> AppResult<()> {
    if let Some(w) = app.get_webview_window(&label(id)) {
        request_visibility(&w, false, false)?;
        w.destroy()?;
    }
    Ok(())
}

/// Hides one note (✕ button / Alt+F4). The window is destroyed to free memory (PRD R5).
pub fn hide(app: &AppHandle, id: i64) -> AppResult<()> {
    if crate::session::is_shutting_down() {
        log::info!("skipping visible=0 persist for note-{id} during OS session shutdown");
        return Ok(());
    }
    notes::set_visible(&*app.state::<AppState>().pool.get()?, id, false)?;
    // A hidden note stays hidden at the next launch, so its log line explains a "missing" note.
    log::info!("note-{id} saved as hidden");
    close_window(app, id)?;
    let _ = app.emit("note://changed", serde_json::json!({ "id": id }));
    Ok(())
}

/// Shows a hidden note where it was placed before, or turns a pinned note that is already on the
/// desktop into an ordinary window (library "바탕화면에 표시" / "꺼내기").
pub fn show(app: &AppHandle, id: i64) -> AppResult<()> {
    show_with_focus(app, id, true)
}

pub(crate) fn show_with_focus(app: &AppHandle, id: i64, focus: bool) -> AppResult<()> {
    show_checked(app, id, focus, false)
}

/// A batch from the active-note list must not resurrect a concurrently trashed note.
pub(crate) fn show_active(app: &AppHandle, id: i64) -> AppResult<()> {
    show_checked(app, id, false, true)
}

fn show_checked(app: &AppHandle, id: i64, focus: bool, active_only: bool) -> AppResult<()> {
    let _storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    let conn = app.state::<AppState>().pool.get()?;
    if active_only && notes::active_identity(&conn, id)?.is_none() { return Err(db_err(crate::i18n::t("err.noteNotFound"))); }
    let take_out = !active_only && notes::visible_window(&conn, id)?.is_some_and(|note| note.desk);
    notes::restore(&conn, id)?;
    notes::set_visible(&conn, id, true)?;
    if take_out {
        notes::set_desk(&conn, id, false)?;
    }
    notes::raise(&conn, id)?;
    let note = notes::active_window(&conn, id)?.ok_or_else(|| db_err("note not found"))?;
    drop(conn);
    if take_out {
        crate::desk::apply(app, id, false)?;
    }
    if ALL_HIDDEN.load(Ordering::Relaxed) {
        set_all_hidden(app, false)?;
    }
    // A pinned note opens behind other windows, so it must not take the typing focus there.
    open_window(app, &note, focus && !note.desk)?;
    let _ = app.emit("note://changed", serde_json::json!({ "id": id }));
    Ok(())
}

pub fn trash(app: &AppHandle, id: i64) -> AppResult<()> {
    notes::trash(&*app.state::<AppState>().pool.get()?, id, now_ms())?;
    close_window(app, id)?;
    let _ = app.emit("note://changed", serde_json::json!({ "id": id }));
    Ok(())
}

pub fn set_always_on_top(app: &AppHandle, id: i64, on_top: bool) -> AppResult<()> {
    if on_top {
        // Saving "always on top" unpinned the note (`notes::patch`); the window follows.
        crate::desk::apply(app, id, false)?;
    }
    if let Some(w) = app.get_webview_window(&label(id)) {
        w.set_always_on_top(on_top)?;
    }
    Ok(())
}

/// Keep the native frame absent when opacity changes. Renderer readiness updates
/// the WebView surface alpha separately without rebuilding the editor or losing edits.
pub fn set_surface_transparency(app: &AppHandle, id: i64, _transparent: bool) -> AppResult<()> {
    if let Some(w) = app.get_webview_window(&label(id)) {
        let (tx, rx) = mpsc::channel();
        // Tao's visible-window flag update can activate the window. The hook must
        // cover set_shadow on the owning UI thread, including bulk settings changes.
        // Callers release storage/DB locks before waiting for this native result.
        app.run_on_main_thread(move || {
            let result = crate::passive_show::guarded(&w, || w.set_shadow(false).map_err(AppError::from));
            let _ = tx.send(result);
        })?;
        rx.recv().map_err(|_| db_err("note shadow update was interrupted"))??;
    }
    Ok(())
}

fn set_all_hidden(app: &AppHandle, hidden: bool) -> AppResult<()> {
    ALL_HIDDEN.store(hidden, Ordering::Relaxed);
    if hidden {
        crate::note_panel::close_all(app);
        for w in note_windows(app) {
            request_visibility(&w, false, false)?;
        }
    } else {
        for w in note_windows(app) {
            request_visibility(&w, true, false)?;
        }
        restore_all(app)?;
    }
    // The library shows desktop/hidden badges from this state as well as `visible`.
    let _ = app.emit("notes://all-hidden", serde_json::json!({ "hidden": hidden }));
    Ok(())
}

/// Whether "hide all" is active (notes keep visible = 1 so "show all" restores the same set).
#[tauri::command]
pub fn notes_all_hidden() -> bool {
    ALL_HIDDEN.load(Ordering::Relaxed)
}

/// Web links and plain `mailto:` only. Some mail clients attach local files named by an
/// `attach=`/`attachment=` parameter, so those links are refused (PRD-0.2 E-06).
fn is_openable_link(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    if url.chars().any(char::is_control) {
        return false;
    }
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return true;
    }
    let Some(rest) = lower.strip_prefix("mailto:") else { return false };
    let query = rest.split_once('?').map_or("", |(_, q)| q);
    !query.split('&').any(|pair| {
        let name = pair.split('=').next().unwrap_or_default().trim();
        name.starts_with("attach")
    })
}

/// Opens a link from a note (Ctrl+click) in the default browser / mail client.
#[tauri::command]
pub async fn note_open_url(app: AppHandle, url: String) -> AppResult<()> {
    use tauri_plugin_opener::OpenerExt;
    let url = url.trim();
    if !is_openable_link(url) {
        return Err(AppError::Other(crate::i18n::t("err.notLink")));
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| AppError::Other(crate::i18n::tf("err.openLink", &[("e", &e)])))
}

/// Toggles every note on/off the desktop. Returns true when notes are now shown.
pub fn toggle_all(app: &AppHandle) -> AppResult<bool> {
    let _storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    let hide = !ALL_HIDDEN.load(Ordering::Relaxed) && !note_windows(app).is_empty();
    set_all_hidden(app, hide)?;
    Ok(!hide)
}

/// Window creation is kept off the tray/shortcut event handlers (wry deadlock on Windows).
pub fn spawn_new(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = create(&app, None, None) {
            log::warn!("new note: {e}");
        }
    });
}

pub fn spawn_toggle_all(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = toggle_all(&app) {
            log::warn!("toggle notes: {e}");
        }
    });
}

// ---- Note background image ("메모 꾸미기") ----

/// Image files offered by the background picker (all decodable by `imaging::decode`).
pub(crate) const IMAGE_EXTS: &[&str] = &["png", "jpg", "jpeg", "gif", "webp", "bmp"];
pub(crate) const ICON_EXTS: &[&str] = &["png", "ico", "jpg", "jpeg", "gif", "webp", "bmp"];

pub(crate) struct DecodedInput {
    pub rgba: image::RgbaImage,
    pub png: Option<Vec<u8>>,
    pub gif: Option<Vec<u8>>,
}

pub(crate) fn store_image(app: &AppHandle, input: &DecodedInput) -> AppResult<String> {
    let hash = crate::imaging::content_hash(input.gif.as_deref().unwrap_or_default(), &input.rgba);
    let store = crate::blob::BlobStore::new(&app.state::<AppState>().paths);
    match &input.png {
        Some(bytes) => store.put_original(&hash, bytes)?,
        None => store.put_original(&hash, &crate::imaging::encode_png(&input.rgba)?)?,
    }
    if let Some(gif) = &input.gif {
        store.put_gif(&hash, gif)?;
    }
    store.put_derivatives(&hash, &input.rgba)?;
    Ok(hash)
}

pub(crate) fn decode_input_bytes(bytes: Vec<u8>) -> AppResult<DecodedInput> {
    let rgba = crate::imaging::decode(&bytes)?;
    let (png, gif) = if crate::imaging::is_png(&bytes) {
        (Some(bytes), None)
    } else if crate::imaging::is_gif(&bytes) {
        (None, Some(bytes))
    } else {
        (None, None)
    };
    Ok(DecodedInput { rgba, png, gif })
}

pub(crate) fn read_image_file(path: &std::path::Path) -> AppResult<DecodedInput> {
    decode_input_bytes(read_image_bytes(path)?)
}

/// Bound the actual read as well as metadata: a selected file can grow concurrently.
pub(crate) fn read_image_bytes(path: &std::path::Path) -> AppResult<Vec<u8>> {
    let file = std::fs::File::open(path)?;
    if file.metadata()?.len() > crate::imaging::MAX_IMAGE_BYTES as u64 {
        return Err(AppError::Other(crate::i18n::t("err.imageTooLarge")));
    }
    read_bounded(file, crate::imaging::MAX_IMAGE_BYTES)
}

fn read_bounded(reader: impl std::io::Read, limit: usize) -> AppResult<Vec<u8>> {
    use std::io::Read;
    let mut bytes = Vec::new();
    reader.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > limit {
        return Err(AppError::Other(crate::i18n::t("err.imageTooLarge")));
    }
    Ok(bytes)
}

pub(crate) fn read_clipboard_image() -> AppResult<DecodedInput> {
    let (candidates, saw_too_large) = clipboard_images()?;
    decode_clipboard_candidates(candidates, saw_too_large)
}

fn decode_clipboard_candidates(candidates: Vec<ClipboardImage>, saw_too_large: bool) -> AppResult<DecodedInput> {
    let mut last_error = None;
    for candidate in candidates {
        let result = match candidate {
            ClipboardImage::Bytes(bytes) => decode_input_bytes(bytes),
            ClipboardImage::Dib(bytes) => crate::imaging::decode_dib(&bytes).map(|rgba| DecodedInput { rgba, png: None, gif: None }),
            ClipboardImage::File(path) => read_image_file(&path),
        };
        match result {
            Ok(decoded) => return Ok(decoded),
            Err(err) => last_error = Some(err),
        }
    }
    if saw_too_large {
        return Err(AppError::Other(crate::i18n::t("err.imageTooLarge")));
    }
    Err(last_error.unwrap_or_else(|| AppError::Other(crate::i18n::t("err.noClipboardImage"))))
}

fn apply_background(app: &AppHandle, id: i64, hash: String) -> AppResult<Note> {
    let mut conn = app.state::<AppState>().pool.get()?;
    let tx = conn.transaction()?;
    crate::db::settings::add_note_background(&tx, &hash)?;
    notes::patch(&tx, id, &notes::Patch { background: Some(hash), ..Default::default() }, now_ms())?;
    let note = notes::get(&tx, id)?.ok_or_else(|| AppError::Other(crate::i18n::t("err.noteNotFound")))?;
    tx.commit()?;
    drop(conn);
    let _ = app.emit("note://changed", serde_json::json!({ "id": id }));
    crate::commands::broadcast_settings(app);
    Ok(note)
}

/// Picks an image file and makes it the note's background. None if the picker was cancelled.
#[tauri::command]
pub async fn note_pick_background(app: AppHandle, id: i64) -> AppResult<Option<Note>> {
    use tauri_plugin_dialog::DialogExt;
    let mut dialog = app
        .dialog()
        .file()
        .set_title(crate::i18n::t("dlg.pickBackground"))
        .add_filter(crate::i18n::t("dlg.imageFilter"), IMAGE_EXTS);
    if let Some(w) = crate::note_panel::dialog_parent(&app, id) {
        dialog = dialog.set_parent(&w);
    }
    let Some(path) = dialog.blocking_pick_file().and_then(|p| p.into_path().ok()) else { return Ok(None) };
    let _storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    let input = read_image_file(&path)?;
    let hash = store_image(&app, &input)?;
    apply_background(&app, id, hash).map(Some)
}

/// Uses the image currently on the clipboard (a bitmap, or a copied image file) as the
/// background. Reads the clipboard directly, so it works even when capture is paused or
/// image capture is turned off.
#[tauri::command]
pub async fn note_background_from_clipboard(app: AppHandle, id: i64) -> AppResult<Note> {
    let _storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    let input = read_clipboard_image()?;
    let hash = store_image(&app, &input)?;
    apply_background(&app, id, hash)
}

enum ClipboardImage {
    Bytes(Vec<u8>),
    Dib(Vec<u8>),
    File(std::path::PathBuf),
}

fn clipboard_images() -> AppResult<(Vec<ClipboardImage>, bool)> {
    use clipboard_win::{Clipboard, formats, raw};
    let mut opened = Clipboard::new();
    for _ in 0..3 {
        if opened.is_ok() {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
        opened = Clipboard::new();
    }
    let _clip = opened.map_err(|e| AppError::Other(format!("clipboard busy: {e}")))?;

    let mut candidates = Vec::new();
    let mut saw_too_large = false;
    if raw::is_format_avail(formats::CF_HDROP) {
        // Match capture's file-list envelope before the Win32 helper allocates strings.
        if raw::size(formats::CF_HDROP).is_some_and(|s| s.get() > 2 * 1024 * 1024) {
            saw_too_large = true;
        } else {
            let mut files = Vec::new();
            if raw::get_file_list(&mut files).is_ok() {
                if files.len() > 4096 {
                    saw_too_large = true;
                } else {
                    for f in files.into_iter().filter(|f| crate::imaging::is_image_path(f)) {
                        candidates.push(ClipboardImage::File(f.into()));
                    }
                }
            }
        }
    }
    let gif_fmt = raw::register_format("GIF").map(|f| f.get());
    let mime_gif = raw::register_format("image/gif").map(|f| f.get());
    let png = raw::register_format("PNG").map(|f| f.get());
    for format in [gif_fmt, mime_gif, png, Some(formats::CF_DIBV5), Some(formats::CF_DIB)].into_iter().flatten() {
        if !raw::is_format_avail(format) {
            continue;
        }
        if raw::size(format).is_some_and(|s| s.get() > crate::imaging::MAX_IMAGE_BYTES) {
            saw_too_large = true;
            continue;
        }
        let mut bytes = Vec::new();
        if raw::get_vec(format, &mut bytes).is_ok() && !bytes.is_empty() {
            if bytes.len() > crate::imaging::MAX_IMAGE_BYTES {
                saw_too_large = true;
                continue;
            }
            // Decoding happens after the clipboard is closed again.
            let is_encoded = [gif_fmt, mime_gif, png].into_iter().flatten().any(|f| f == format);
            candidates.push(if is_encoded { ClipboardImage::Bytes(bytes) } else { ClipboardImage::Dib(bytes) });
        }
    }
    Ok((candidates, saw_too_large))
}

#[cfg(test)]
mod appearance_tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use crate::db::{migrations, settings};
    use r2d2_sqlite::rusqlite::Connection;

    #[test]
    fn note_links_open_web_and_plain_mail_only() {
        assert!(is_openable_link("https://example.com/a?b=c"));
        assert!(is_openable_link("mailto:someone@example.com?subject=hi&body=there"));
        assert!(!is_openable_link("mailto:a@b.c?attach=C:/Users/me/secret.txt"));
        assert!(!is_openable_link("MAILTO:a@b.c?subject=x&Attachment=%5Cfile"));
        assert!(!is_openable_link("file:///C:/Windows"));
        assert!(!is_openable_link("https://example.com/\u{7}"));
        assert!(!is_openable_link("javascript:alert(1)"));
    }

    #[test]
    fn flyout_move_burst_coalesces_to_one_latest_position_job() {
        let (tx, rx) = mpsc::channel();
        for position in 0..100 {
            let tx = tx.clone();
            schedule_flyout_position(Duration::from_millis(400), move || {
                tx.send(position).unwrap();
            });
        }
        drop(tx);
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), 99);
        assert_eq!(rx.recv_timeout(Duration::from_millis(800)), Err(mpsc::RecvTimeoutError::Disconnected));
    }

    #[test]
    fn surface_waits_for_native_preparation_and_renderer_in_either_order() {
        for renderer_first in [false, true] {
            let mut state = Presentation { desired_visible: true, ..Default::default() };
            if renderer_first { state.ready = true; } else { state.prepared = true; }
            assert!(!state.may_show(false));
            state.ready = true;
            state.prepared = true;
            assert!(state.may_show(false));
            assert!(!state.focus_pending, "restore/flyout readiness never requests focus");
            assert!(!state.may_show(true), "hide-all must suppress even an earlier queued show");
        }
    }

    #[test]
    fn hide_while_surface_pending_cancels_show_and_focus_until_explicit_request() {
        let mut state = Presentation { desired_visible: true, focus_pending: true, ..Default::default() };
        state.request(true, false);
        assert!(state.focus_pending, "a passive restore must not erase an explicit pending focus");
        state.request(false, false);
        state.prepared = true;
        state.ready = true;
        assert!(!state.may_show(false));
        assert!(!state.focus_pending);
        state.request(true, false);
        assert!(state.may_show(false));
        assert!(!state.focus_pending, "show-all must not restore a cancelled focus request");
        state.request(true, true);
        assert!(state.focus_pending, "an explicit focused open may focus once ready");
        state.ready = false;
        assert!(!state.may_show(false), "failed native surface setup cannot reveal a note");
    }

    #[test]
    fn destroyed_window_callbacks_cannot_target_replacement_with_same_label() {
        let label = "test-surface-replacement";
        let make = |generation| SurfaceSlot::new(generation, 0, Presentation::default());
        let old = make(1);
        let replacement = make(2);
        SURFACES.lock().unwrap().insert(label.into(), old.clone());
        assert!(current_surface(label, &old));
        SURFACES.lock().unwrap().insert(label.into(), replacement.clone());
        assert!(!current_surface(label, &old));
        forget_surface(label, &old);
        assert!(current_surface(label, &replacement), "old Destroyed must not remove the replacement");
        forget_surface(label, &replacement);
        assert!(!current_surface(label, &replacement));
    }

    #[test]
    fn staggered_restore_waits_only_for_the_ready_surface() {
        let label = "test-surface-restore-step";
        let slot = SurfaceSlot::new(1, 0, Presentation::default());
        SURFACES.lock().unwrap().insert(label.into(), slot.clone());
        let started = Instant::now();
        assert!(!wait_until_ready(label, Duration::from_millis(60)), "an unready surface times out");
        assert!(started.elapsed() >= Duration::from_millis(60));
        slot.presentation.lock().unwrap().ready = true;
        let started = Instant::now();
        assert!(wait_until_ready(label, Duration::from_secs(5)), "a ready surface releases the next note");
        assert!(started.elapsed() < Duration::from_secs(1));
        forget_surface(label, &slot);
        assert!(!wait_until_ready(label, Duration::ZERO), "a destroyed surface is never ready");
    }

    fn restore_pending(label: &str, generation: u64, created: Instant) -> (PendingRestore, Arc<SurfaceSlot>) {
        let slot = SurfaceSlot::new(generation, 0, Presentation::default());
        SURFACES.lock().unwrap().insert(label.into(), slot.clone());
        (PendingRestore { label: label.into(), generation, created }, slot)
    }

    #[test]
    fn restore_limits_pending_surfaces_and_accepts_out_of_order_ready() {
        let now = Instant::now();
        let (first, first_slot) = restore_pending("test-restore-bound-first", 1, now);
        let (second, second_slot) = restore_pending("test-restore-bound-second", 2, now);
        let mut queue = RestoreQueue { requested: true, bounded: true, failed: false, pending: vec![first] };
        assert_eq!(queue.gate(now, RESTORE_CONCURRENCY, false), RestoreGate::Available);
        queue.pending.push(second);
        assert_eq!(queue.gate(now, RESTORE_CONCURRENCY, false), RestoreGate::Waiting);
        second_slot.presentation.lock().unwrap().ready = true;
        assert_eq!(queue.gate(now, RESTORE_CONCURRENCY, false), RestoreGate::Available);
        assert_eq!(queue.pending.len(), 1);
        assert_eq!(queue.pending[0].generation, 1, "the unresolved earlier note still occupies a slot");
        assert_eq!(queue.gate(now, 1, false), RestoreGate::Waiting, "finish must drain even the final single note");
        first_slot.presentation.lock().unwrap().ready = true;
        assert_eq!(queue.gate(now, 1, false), RestoreGate::Available);
        forget_surface("test-restore-bound-first", &first_slot);
        forget_surface("test-restore-bound-second", &second_slot);
    }

    #[test]
    fn restore_drops_destroyed_or_replaced_generations() {
        let now = Instant::now();
        let (gone, gone_slot) = restore_pending("test-restore-bound-gone", 1, now);
        let (replaced, old_slot) = restore_pending("test-restore-bound-replaced", 2, now);
        forget_surface("test-restore-bound-gone", &gone_slot);
        let (_, replacement) = restore_pending("test-restore-bound-replaced", 3, now);
        let mut queue = RestoreQueue { requested: true, bounded: true, failed: false, pending: vec![gone, replaced] };
        assert_eq!(queue.gate(now, RESTORE_CONCURRENCY, false), RestoreGate::Available);
        assert!(queue.pending.is_empty());
        assert!(current_surface("test-restore-bound-replaced", &replacement));
        assert!(!old_slot.presentation.lock().unwrap().ready);
        forget_surface("test-restore-bound-replaced", &replacement);
    }

    #[test]
    fn restore_timeout_returns_to_fallback_without_destroying_loading_editors() {
        let now = Instant::now();
        let (pending, slot) = restore_pending("test-restore-bound-timeout", 1, now - RESTORE_READY_TIMEOUT);
        let mut queue = RestoreQueue { requested: true, bounded: true, failed: false, pending: vec![pending] };
        assert_eq!(queue.gate(now - Duration::from_millis(1), 1, false), RestoreGate::Waiting);
        assert_eq!(queue.gate(now, 1, false), RestoreGate::TimedOut);
        assert!(queue.before_open(), "remaining notes must still be restored by the original policy");
        assert!(!queue.bounded);
        assert!(queue.failed, "fallback must remain distinguishable from successful bounded restoration");
        assert!(queue.pending.is_empty());
        assert!(!queue.track("test-restore-bound-timeout"), "false selects the existing 150ms wait");
        assert!(current_surface("test-restore-bound-timeout", &slot), "timeout must not destroy a loading editor");
        forget_surface("test-restore-bound-timeout", &slot);
    }

    #[test]
    fn restore_cancels_on_shutdown_and_ready_wins_over_expired_deadline() {
        let now = Instant::now();
        let (pending, slot) = restore_pending("test-restore-bound-shutdown", 1, now - RESTORE_READY_TIMEOUT);
        let mut queue = RestoreQueue { requested: true, bounded: true, failed: false, pending: vec![pending] };
        assert_eq!(queue.gate(now, RESTORE_CONCURRENCY, true), RestoreGate::Cancelled);
        assert_eq!(queue.pending.len(), 1);
        slot.presentation.lock().unwrap().ready = true;
        assert_eq!(queue.gate(now, 1, false), RestoreGate::Available, "a completed surface is not a timeout");
        assert!(queue.pending.is_empty());
        forget_surface("test-restore-bound-shutdown", &slot);
    }

    #[test]
    fn restore_waits_out_a_storage_transition_instead_of_abandoning_remaining_notes() {
        let transition = std::sync::Arc::new(AtomicBool::new(true));
        let flag = transition.clone();
        let closing = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(60));
            // The transition itself needs the storage lock: the waiter must not hold it.
            let _storage = crate::storage::lock();
            flag.store(false, Ordering::SeqCst);
        });
        let storage = settle(|| false, || transition.load(Ordering::SeqCst));
        assert!(storage.is_some(), "closing one note must not stop the remaining notes from opening");
        assert!(!transition.load(Ordering::SeqCst), "nothing may be opened while the transition is running");
        drop(storage);
        closing.join().unwrap();
    }

    #[test]
    fn restore_stops_waiting_when_the_session_ends_during_a_transition() {
        let checks = AtomicUsize::new(0);
        let stopped = || checks.fetch_add(1, Ordering::SeqCst) >= 2;
        assert!(settle(stopped, || true).is_none());
        assert_eq!(checks.load(Ordering::SeqCst), 3, "a transition alone must not end the wait");
        assert!(settle(|| true, || false).is_none());
    }

    #[cfg(feature = "native-validation")]
    #[test]
    fn validation_restore_policy_defaults_to_bounded_and_requires_explicit_legacy() {
        assert_eq!(validation_restore_policy(None), Some(true));
        assert_eq!(validation_restore_policy(Some("2")), Some(true));
        assert_eq!(validation_restore_policy(Some("legacy")), Some(false));
        for invalid in ["", "0", "1", "3", "false", " 2"] {
            assert_eq!(validation_restore_policy(Some(invalid)), None);
        }
    }

    #[cfg(not(feature = "native-validation"))]
    #[test]
    fn ordinary_restore_uses_the_bounded_policy_without_diagnostic_configuration() {
        let queue = RestoreQueue::new();
        assert!(queue.requested && queue.bounded && !queue.failed);
        assert!(queue.pending.is_empty());
    }

    #[test]
    fn flush_skips_only_windows_that_never_became_ready() {
        let label = "test-surface-flush";
        let slot = SurfaceSlot::new(1, 0, Presentation::default());
        SURFACES.lock().unwrap().insert(label.into(), slot.clone());
        assert!(!answers_flush(label), "a loading window has no flush listener and no edits");
        slot.presentation.lock().unwrap().ready = true;
        assert!(answers_flush(label));
        {
            let mut state = slot.presentation.lock().unwrap();
            state.ready = false;
            state.announced = true;
        }
        assert!(answers_flush(label), "a window shown before keeps being flushed during a surface update");
        forget_surface(label, &slot);
        assert!(answers_flush(label), "an unknown window is waited for as before");
    }

    #[test]
    fn asynchronous_readiness_restores_saved_order_within_topmost_group() {
        let candidates = [(10, 10, false), (40, 40, false), (30, 30, false), (21, 21, true)];
        assert_eq!(order_anchor(20, false, candidates), Some(30));
        assert_eq!(order_anchor(20, true, candidates), Some(21));
        assert_eq!(order_anchor(40, false, candidates), None);
        // Once the lower note receives explicit focus, a late ready note goes below it.
        let after_focus = [(10, 41, false), (40, 40, false)];
        assert_eq!(order_anchor(30, false, after_focus), Some(40));
        assert_eq!(order_anchor(40, false, after_focus), Some(10));
    }

    #[test]
    fn bounded_image_read_rejects_growth_without_consuming_rest() {
        let bytes = vec![1; 1024];
        let mut cursor = std::io::Cursor::new(&bytes);
        assert!(read_bounded(&mut cursor, 16).is_err());
        assert_eq!(cursor.position(), 17);
        assert_eq!(read_bounded(std::io::Cursor::new([1; 16]), 16).unwrap(), vec![1; 16]);
    }

    #[test]
    fn creation_copies_background_defaults_without_changing_existing_notes() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrations::run(&mut conn).unwrap();
        let existing = notes::create(&conn, &NewNote::default()).unwrap();
        let bg = notes::Background { hash: "a".repeat(64), tint: 70, blur: true, pos: 35 };
        settings::set(&conn, settings::DEFAULT_NOTE_BG, &bg).unwrap();
        settings::set(&conn, settings::DEFAULT_NOTE_TRANSPARENT, &true).unwrap();
        settings::set(&conn, settings::DEFAULT_NOTE_OPACITY, &43).unwrap();
        let created = notes::create(&conn, &NewNote::default()).unwrap();
        apply_note_defaults(&conn, created.id).unwrap();
        let created = notes::get(&conn, created.id).unwrap().unwrap();
        assert_eq!(created.bg_hash, Some(bg.hash));
        assert_eq!(created.bg_tint, 70);
        assert!(created.bg_blur && created.bg_transparent);
        assert_eq!((created.bg_opacity, created.effective_bg_opacity()), (43, 0));
        assert_eq!(created.bg_pos, 35);
        let existing = notes::get(&conn, existing.id).unwrap().unwrap();
        assert!(existing.bg_hash.is_none());
        assert!(!existing.bg_transparent);
        assert_eq!(existing.bg_opacity, 100);
        settings::remove(&conn, settings::DEFAULT_NOTE_BG).unwrap();
        settings::set(&conn, settings::DEFAULT_NOTE_TRANSPARENT, &false).unwrap();
        settings::set(&conn, settings::DEFAULT_NOTE_OPACITY, &11).unwrap();
        let created = notes::get(&conn, created.id).unwrap().unwrap();
        assert!(created.bg_hash.is_some() && created.bg_transparent);
        assert_eq!(created.bg_opacity, 43);
        let next = notes::create(&conn, &NewNote::default()).unwrap();
        apply_note_defaults(&conn, next.id).unwrap();
        let next = notes::get(&conn, next.id).unwrap().unwrap();
        assert_eq!((next.bg_opacity, next.effective_bg_opacity()), (11, 11));
    }

    #[test]
    fn new_notes_copy_random_pool_and_remain_independent_of_later_defaults() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrations::run(&mut conn).unwrap();
        let choices = vec!["a".repeat(64), "b".repeat(64)];
        let bg = notes::Background { hash: choices[0].clone(), tint: 42, blur: true, pos: 100 };
        settings::set_default_note_background(&conn, Some(&bg), &choices).unwrap();
        let mut saved = Vec::new();
        for _ in 0..20 {
            let n = notes::create(&conn, &NewNote::default()).unwrap();
            apply_note_defaults(&conn, n.id).unwrap();
            let n = notes::get(&conn, n.id).unwrap().unwrap();
            assert_eq!(n.bg_choices, choices);
            assert!(choices.contains(n.bg_hash.as_ref().unwrap()));
            assert_eq!((n.bg_tint, n.bg_blur, n.bg_pos), (42, true, 100));
            saved.push((n.id, n.bg_hash));
        }
        settings::set_default_note_background(&conn, None, &["c".repeat(64)]).unwrap();
        let fresh = notes::create(&conn, &NewNote::default()).unwrap();
        apply_note_defaults(&conn, fresh.id).unwrap();
        assert_eq!(notes::get(&conn, fresh.id).unwrap().unwrap().bg_hash, Some("c".repeat(64)));
        for (id, selected) in saved {
            let n = notes::get(&conn, id).unwrap().unwrap();
            assert_eq!(n.bg_hash, selected);
            assert_eq!(n.bg_choices, choices);
        }
    }

    #[test]
    fn clipboard_candidates_fall_back_when_primary_representation_is_unreadable() {
        let gif = crate::imaging::test_gif(&[[12, 34, 56, 255], [78, 90, 12, 255]]);
        let decoded = decode_clipboard_candidates(
            vec![
                ClipboardImage::File(std::path::PathBuf::from("nonexistent-clipboard-image.png")),
                ClipboardImage::Bytes(b"not a valid gif".to_vec()),
                ClipboardImage::Bytes(gif.clone()),
            ],
            true,
        )
        .unwrap();
        assert_eq!(decoded.gif.as_deref(), Some(gif.as_slice()));
        assert!(decode_clipboard_candidates(Vec::new(), false).is_err());
        let too_large = decode_clipboard_candidates(Vec::new(), true).err().unwrap().to_string();
        assert_eq!(too_large, crate::i18n::t("err.imageTooLarge"));
    }

    #[test]
    fn retry_backoff_is_bounded_and_interruptible() {
        assert_eq!(retry_backoff(0), Some(Duration::from_millis(500)));
        assert_eq!(retry_backoff(1), Some(Duration::from_millis(1500)));
        assert_eq!(retry_backoff(2), Some(Duration::from_millis(3000)));
        assert_eq!(retry_backoff(3), None);

        let started = Instant::now();
        assert!(!sleep_interruptible(Duration::from_secs(5), || true));
        assert!(started.elapsed() < Duration::from_millis(200));
    }

    #[test]
    fn transient_background_error_in_note_surface_ready_still_allows_presentation() {
        let mut state = Presentation { prepared: true, desired_visible: true, transparent: true, ..Default::default() };
        apply_ready_background(&mut state, Some([255, 255, 255]), Err(AppError::Other("COM busy".into())), "note-1");
        assert!(state.ready, "transient background error must not strand the note hidden");
        assert!(state.may_show(false));
        assert!(state.transparent, "previous transparency state is preserved on failure");

        apply_ready_background(&mut state, Some([255, 255, 255]), Ok(()), "note-1");
        assert!(state.ready && !state.transparent);
    }

    #[test]
    fn reconcile_watchdog_recovers_missing_hidden_prepared_and_stuck_loading_notes() {
        let base = SurfaceSnapshot {
            window_exists: true,
            hwnd_valid: true,
            native_visible: false,
            desired_visible: true,
            prepared: true,
            ready: false,
            shown: false,
            announced: false,
            age: Duration::from_secs(1),
            recovery_attempts: 0,
            since_last_recovery: None,
        };
        assert_eq!(decide_reconcile_action(base, true, false), ReconcileAction::None, "hide-all suppresses recovery");
        assert_eq!(
            decide_reconcile_action(SurfaceSnapshot { desired_visible: false, ready: true, ..base }, false, false),
            ReconcileAction::None,
            "a window being closed/hidden (`desired_visible=false`) must never be resurrected"
        );
        assert_eq!(
            decide_reconcile_action(SurfaceSnapshot { window_exists: false, ..base }, false, false),
            ReconcileAction::OpenMissing
        );
        assert_eq!(
            decide_reconcile_action(SurfaceSnapshot { hwnd_valid: false, ..base }, false, false),
            ReconcileAction::RecreateStuck
        );
        assert_eq!(decide_reconcile_action(base, false, true), ReconcileAction::RecreateStuck);
        assert_eq!(
            decide_reconcile_action(SurfaceSnapshot { ready: true, shown: true, native_visible: true, ..base }, false, false),
            ReconcileAction::ReclampOnly
        );
        assert_eq!(
            decide_reconcile_action(SurfaceSnapshot { ready: true, shown: false, native_visible: false, ..base }, false, false),
            ReconcileAction::PresentPrepared
        );
        assert_eq!(
            decide_reconcile_action(SurfaceSnapshot { ready: true, shown: true, native_visible: false, ..base }, false, false),
            ReconcileAction::PresentPrepared
        );
        assert_eq!(
            decide_reconcile_action(SurfaceSnapshot { prepared: false, age: STUCK_RELOAD_AFTER, ..base }, false, false),
            ReconcileAction::RePrepare
        );
        // Must not interrupt frontend's 8.35s note_surface_ready backoff (< 12s).
        assert_eq!(
            decide_reconcile_action(SurfaceSnapshot { age: Duration::from_secs(11), ..base }, false, false),
            ReconcileAction::None,
            "loading note inside frontend 8.35s backoff window must not be reloaded early"
        );
        assert!(STUCK_RELOAD_AFTER >= Duration::from_secs(12));
        assert_eq!(
            decide_reconcile_action(SurfaceSnapshot { age: STUCK_RELOAD_AFTER, ..base }, false, false),
            ReconcileAction::ReloadStuck
        );
        // After a reload, RecreateStuck must wait the full STUCK_RECREATE_GRACE from `last_recovery`.
        assert_eq!(
            decide_reconcile_action(
                SurfaceSnapshot {
                    age: Duration::from_secs(20),
                    recovery_attempts: 1,
                    since_last_recovery: Some(Duration::from_secs(2)),
                    ..base
                },
                false,
                false
            ),
            ReconcileAction::None,
            "recently reloaded window must get full grace period before recreation"
        );
        assert_eq!(
            decide_reconcile_action(
                SurfaceSnapshot {
                    age: Duration::from_secs(24),
                    recovery_attempts: 1,
                    since_last_recovery: Some(STUCK_RECREATE_GRACE),
                    ..base
                },
                false,
                false
            ),
            ReconcileAction::RecreateStuck
        );
        assert_eq!(
            decide_reconcile_action(
                SurfaceSnapshot {
                    age: Duration::from_secs(40),
                    recovery_attempts: MAX_RECOVERIES_PER_SLOT,
                    since_last_recovery: Some(STUCK_RECREATE_GRACE),
                    ..base
                },
                false,
                false
            ),
            ReconcileAction::None,
            "bounded recovery prevents infinite recreate loops"
        );
    }

    #[test]
    fn native_window_lookups_run_with_presentation_unlocked() {
        // A lookup from a worker thread waits for the UI thread, which may itself be waiting
        // for `presentation`; holding the lock here would freeze the whole app.
        let slot = SurfaceSlot::new(
            1,
            1,
            Presentation { desired_visible: true, prepared: true, ready: true, shown: true, ..Default::default() },
        );
        let unlocked = || slot.presentation.try_lock().is_ok();

        let snapshot = slot.snapshot(unlocked, unlocked);
        assert!(snapshot.hwnd_valid, "HWND validity is looked up without the lock");
        assert!(snapshot.native_visible, "native visibility is looked up without the lock");
        assert!(snapshot.desired_visible && snapshot.prepared && snapshot.ready && snapshot.shown);
        assert!(!slot.is_unshown(unlocked), "the watchdog looks up visibility without the lock");

        assert!(slot.is_unshown(|| false), "a note Windows reports as hidden still needs presenting");
        slot.presentation.lock().unwrap().shown = false;
        assert!(slot.is_unshown(|| true), "a note that was never presented still needs presenting");
        slot.presentation.lock().unwrap().desired_visible = false;
        assert!(!slot.is_unshown(|| false), "a closed note is left alone");
    }

    #[test]
    fn restore_coordinator_defers_reconcile_while_restoring_and_drains_once_on_finish() {
        let coord = ReconcileCoordinator::new();
        assert_eq!(coord.request_reconcile(), ReconcileAttempt::RunNow);

        coord.begin_restore();
        assert_eq!(coord.request_reconcile(), ReconcileAttempt::DeferredUntilRestoreFinishes);
        assert_eq!(coord.request_reconcile(), ReconcileAttempt::DeferredUntilRestoreFinishes);
        assert!(coord.end_restore(), "deferred reconcile triggers once after restore_queue.finish()");
        assert!(!coord.end_restore(), "pending flag was already consumed");
        assert_eq!(coord.request_reconcile(), ReconcileAttempt::RunNow);

        // Clean restore with no concurrent reconcile triggers returns false on finish.
        coord.begin_restore();
        assert!(!coord.end_restore());
    }

    #[test]
    fn live_db_check_prevents_resurrection_of_hidden_or_trashed_notes() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrations::run(&mut conn).unwrap();
        let kept = notes::create(&conn, &NewNote { at: 1, ..Default::default() }).unwrap();
        let hidden = notes::create(&conn, &NewNote { at: 2, ..Default::default() }).unwrap();
        let trashed = notes::create(&conn, &NewNote { at: 3, ..Default::default() }).unwrap();

        notes::set_visible(&conn, hidden.id, false).unwrap();
        notes::trash(&conn, trashed.id, 10).unwrap();

        assert!(notes::visible_window(&conn, kept.id).unwrap().is_some());
        assert!(notes::visible_window(&conn, hidden.id).unwrap().is_none());
        assert!(notes::visible_window(&conn, trashed.id).unwrap().is_none());

        assert!(should_keep_opened_window(false, true));
        assert!(!should_keep_opened_window(false, false), "window hidden/trashed mid-open must be destroyed");
        assert!(!should_keep_opened_window(true, true), "window opened during shutdown must be destroyed");
    }

    #[test]
    fn existing_window_open_recreates_invalid_or_stuck_unready_windows_only() {
        assert!(should_recreate_existing_on_open(false, true, false, true, true, Duration::ZERO));
        assert!(should_recreate_existing_on_open(true, false, false, true, true, Duration::ZERO));
        // Focused open from Library on a note stuck unready from boot recreates it immediately.
        assert!(should_recreate_existing_on_open(true, true, true, false, false, EXISTING_STUCK_RECREATE_AFTER));
        // Brand-new loading note (<2s) or passive restore keeps waiting instead of thrashing.
        assert!(!should_recreate_existing_on_open(true, true, true, false, false, Duration::from_millis(500)));
        assert!(!should_recreate_existing_on_open(true, true, false, false, false, Duration::from_secs(10)));
        // Ready or previously shown notes are never destroyed on Library open.
        assert!(!should_recreate_existing_on_open(true, true, true, true, true, Duration::from_secs(60)));
        assert!(!should_recreate_existing_on_open(true, true, true, false, true, Duration::from_secs(60)));
    }

    #[test]
    fn offscreen_reclamp_moves_unreachable_windows_back_to_primary_work_area() {
        let primary = MonitorBounds { x: 0, y: 0, width: 1920, height: 1080 };
        let work_area = MonitorBounds { x: 0, y: 0, width: 1920, height: 1040 };
        let monitors = [primary];

        // On-screen window stays put.
        assert_eq!(resolve_reclamp_position((200, 150), Some((200, 150)), &monitors, Some(work_area), 3), None);
        // Window left on a disconnected secondary monitor is re-clamped onto primary work area.
        assert_eq!(
            resolve_reclamp_position((2500, 100), Some((2500, 100)), &monitors, Some(work_area), 3),
            Some(PhysicalPosition::new(80 + 3 * SPAWN_OFFSET, 80 + 3 * SPAWN_OFFSET))
        );
        // Window pushed off-screen during early boot while saved pos IS reachable returns to saved pos.
        assert_eq!(
            resolve_reclamp_position((-5000, -5000), Some((300, 220)), &monitors, Some(work_area), 3),
            Some(PhysicalPosition::new(300, 220))
        );
    }
}
