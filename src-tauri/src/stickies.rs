//! Desktop sticky-note windows (PRD F4): one undecorated webview window per note.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, LazyLock, Mutex};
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
/// Offset of a new note from the cursor / from the note it was spawned from.
const SPAWN_OFFSET: i32 = 24;

/// "Hide all" state (PRD F4-9): windows are hidden but each note keeps visible = 1.
static ALL_HIDDEN: AtomicBool = AtomicBool::new(false);
static SURFACE_GENERATION: AtomicU64 = AtomicU64::new(1);
static SURFACE_Z: AtomicI64 = AtomicI64::new(0);
static SURFACES: LazyLock<Mutex<HashMap<String, Arc<SurfaceSlot>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Default)]
struct Presentation {
    prepared: bool,
    ready: bool,
    desired_visible: bool,
    focus_pending: bool,
    shown: bool,
    announced: bool,
    transparent: bool,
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
    presentation: Mutex<Presentation>,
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
    if !state.may_show(ALL_HIDDEN.load(Ordering::Relaxed)) {
        if state.shown {
            window.hide()?;
            state.shown = false;
            crate::webview_memory::low(window);
        }
        return Ok(());
    }
    if !state.shown {
        crate::webview_memory::normal(window);
        if state.focus_pending {
            window.show()?;
        } else {
            // Preserve Tao's visibility cache without the CBT veto that can leave
            // Windows with no foreground window after deactivating the prior one.
            crate::passive_show::show(window)?;
        }
        state.shown = true;
        if !state.focus_pending {
            restore_surface_order(window, slot)?;
        }
    }
    if state.focus_pending {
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
        let first_ready = !state.ready;
        state.ready = false;
        apply_webview_background(window, color)?;
        state.transparent = color.is_none();
        state.ready = true;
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

/// Startup creates saved windows serially on a worker, topmost first, with at most
/// two surfaces waiting for readiness. Setup never waits for a note (PRD-0.2 B-08).
/// A readiness timeout returns to `RESTORE_STEP` pacing so remaining notes can open;
/// `restore_surface_order` keeps the saved stack in either policy.
pub fn restore_staggered(app: &AppHandle) -> AppResult<()> {
    let notes = notes::visible_windows(&*app.state::<AppState>().pool.get()?)?;
    if let Some(z) = notes.iter().map(|note| note.z).max() {
        SURFACE_Z.fetch_max(z, Ordering::Relaxed);
    }
    let app = app.clone();
    std::thread::Builder::new().name("note-restore".into()).spawn(move || {
        let mut restore_queue = RestoreQueue::new();
        for note in notes.iter().rev() {
            if !restore_queue.before_open() { return; }
            #[cfg(feature = "native-validation")]
            let create_started = Instant::now();
            #[cfg(feature = "native-validation")]
            crate::validation::record("restore_create_begin", serde_json::json!({
                "label": label(note.id), "bounded": restore_queue.bounded, "inFlight": restore_queue.pending.len(),
            }));
            let opened = {
                // Same guard as "show all"; exit and data transitions stop the rest.
                let _storage = crate::storage::lock();
                if crate::lifecycle::is_transitioning() {
                    #[cfg(feature = "native-validation")]
                    crate::validation::record("restore_cancelled", serde_json::json!({ "reason": "storage_transition_before_create", "label": label(note.id) }));
                    log::info!("note restore stopped by a storage transition");
                    return;
                }
                open_window(&app, note, false)
            };
            #[cfg(feature = "native-validation")]
            crate::validation::record("restore_create_end", serde_json::json!({
                "label": label(note.id), "elapsedMs": create_started.elapsed().as_millis() as u64,
                "succeeded": opened.is_ok(), "error": opened.as_ref().err().map(ToString::to_string),
                "generation": SURFACES.lock().unwrap_or_else(|e| e.into_inner()).get(&label(note.id)).map(|slot| slot.generation),
            }));
            match opened {
                Ok(window) => {
                    if restore_queue.track(window.label()) { continue; }
                    wait_until_ready(window.label(), RESTORE_STEP);
                }
                Err(e) => {
                    restore_queue.failed = true;
                    log::warn!("restore note {}: {e}", note.id);
                }
            }
        }
        restore_queue.finish();
    })?;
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

    fn gate(&mut self, now: Instant, capacity: usize, transitioning: bool) -> RestoreGate {
        if transitioning { return RestoreGate::Cancelled; }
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
            let gate = self.gate(Instant::now(), capacity, crate::lifecycle::is_transitioning());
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
                    log::info!("note restore stopped by a storage transition");
                    #[cfg(feature = "native-validation")]
                    crate::validation::record("restore_cancelled", serde_json::json!({ "reason": "storage_transition", "inFlight": self.pending.len() }));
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

/// Picks the saved position if it is still on a connected monitor, otherwise a spot on the
/// primary monitor's work area (PRD F4-8).
pub(crate) fn placed_position(app: &AppHandle, note: &notes::WindowState) -> Option<PhysicalPosition<i32>> {
    let monitors = app.available_monitors().ok()?;
    if let (Some(x), Some(y)) = (note.x, note.y) {
        // The grab area (top-left of the title bar) must be reachable.
        let (px, py) = (x + 40, y + 16);
        let on_screen = monitors.iter().any(|m| {
            let (p, s) = (m.position(), m.size());
            px >= p.x && py >= p.y && px < p.x + s.width as i32 && py < p.y + s.height as i32
        });
        if on_screen {
            return Some(PhysicalPosition::new(x, y));
        }
    }
    let primary = app.primary_monitor().ok().flatten().or_else(|| monitors.into_iter().next())?;
    let area = primary.work_area();
    let cascade = (note.id % 8) as i32 * SPAWN_OFFSET;
    Some(PhysicalPosition::new(area.position.x + 80 + cascade, area.position.y + 80 + cascade))
}

pub fn open(app: &AppHandle, note: &Note, focus: bool) -> AppResult<WebviewWindow> {
    open_window(app, &notes::WindowState::from(note), focus)
}

pub(crate) fn open_window(app: &AppHandle, note: &notes::WindowState, focus: bool) -> AppResult<WebviewWindow> {
    if let Some(w) = app.get_webview_window(&label(note.id)) {
        let slot = SURFACES.lock().unwrap_or_else(|e| e.into_inner()).get(w.label()).cloned()
            .ok_or_else(|| AppError::Other("note surface is not registered".into()))?;
        let visible = !ALL_HIDDEN.load(Ordering::Relaxed);
        queue_surface(&w, slot, move |window, state| {
            // Tao also calls ShowWindow when updating shadow flags on visible windows.
            crate::passive_show::guarded(window, || window.set_shadow(false).map_err(AppError::from))?;
            state.request(visible, focus);
            Ok(())
        }, None)?;
        return Ok(w);
    }

    let pos = placed_position(app, note);
    let visible = !ALL_HIDDEN.load(Ordering::Relaxed);
    let generation = SURFACE_GENERATION.fetch_add(1, Ordering::Relaxed);
    SURFACE_Z.fetch_max(note.z, Ordering::Relaxed);
    let slot = Arc::new(SurfaceSlot {
        generation,
        z: AtomicI64::new(note.z),
        presentation: Mutex::new(Presentation { desired_visible: visible, focus_pending: visible && focus, ..Default::default() }),
    });
    {
        use std::collections::hash_map::Entry;
        let mut registry = SURFACES.lock().unwrap_or_else(|e| e.into_inner());
        match registry.entry(label(note.id)) {
            Entry::Vacant(entry) => { entry.insert(slot.clone()); }
            Entry::Occupied(_) => return Err(AppError::Other("note window is already being prepared".into())),
        }
    }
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
    crate::webview_memory::watch_process_failure(&w);
    attach_events(app, &w, note.id, slot.clone());
    crate::tray::apply_window_icon(app, &w);
    crate::webview_memory::attach(&w, false);
    crate::items::watch_drops(&w, note.id);
    if let Some(pos) = pos
        && let Err(error) = w.set_position(pos) {
            forget_surface(w.label(), &slot);
            let _ = w.destroy();
            return Err(error.into());
        }
    let pinned = note.desk;
    queue_surface(&w, slot, move |window, state| {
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
            // Alt+F4 hides the note instead of deleting it, after its edits are saved.
            api.prevent_close();
            request_close(&app, id);
        }
        WindowEvent::Destroyed => {
            forget_surface(window.label(), &slot);
            // Hidden, deleted or closed: the note's settings panel has nothing left to edit.
            crate::note_panel::close_for(&app, id);
        }
        _ => {}
    });
}

/// Timeout/failure cancels closing; it never destroys an unacknowledged editor.
fn request_close(app: &AppHandle, id: i64) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = crate::lifecycle::hide(&app, id).await { log::warn!("note close cancelled: {e}"); }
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
    let pos = window.outer_position()?;
    let scale = window.scale_factor()?;
    let size = window.inner_size()?.to_logical::<f64>(scale);
    let monitor = window.current_monitor()?.and_then(|m| m.name().cloned());
    let g = Geometry { x: pos.x, y: pos.y, w: size.width.round() as u32, h: size.height.round() as u32 };
    notes::update_geometry(&*app.state::<AppState>().pool.get()?, id, g, monitor.as_deref())
}

/// Position for a new note: next to `near` if given, otherwise at the mouse cursor (or adjacent to
/// the flyout when spawned from inside the always-on-top flyout).
fn spawn_position(app: &AppHandle, near: Option<&WebviewWindow>, cursor: Option<(f64, f64)>, avoid_flyout: bool) -> Option<(i32, i32)> {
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
    let (w, h) = ((notes::DEFAULT_W as f64 * scale) as i32, (notes::DEFAULT_H as f64 * scale) as i32);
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
    let (x, y) = spawn_position(app, near.as_ref(), cursor, !focus).unzip();
    let state = app.state::<AppState>();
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
    notes::set_visible(&*app.state::<AppState>().pool.get()?, id, false)?;
    close_window(app, id)?;
    let _ = app.emit("note://changed", serde_json::json!({ "id": id }));
    Ok(())
}

/// Shows a hidden note, or turns a desktop-pinned note back into an ordinary window
/// (library "바탕화면에 표시" / "꺼내기").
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
    notes::restore(&conn, id)?;
    notes::set_visible(&conn, id, true)?;
    notes::raise(&conn, id)?;
    let note = notes::active_window(&conn, id)?.ok_or_else(|| db_err("note not found"))?;
    drop(conn);
    // `set_visible` cleared the pin; an open pinned window follows.
    crate::desk::apply(app, id, false)?;
    if ALL_HIDDEN.load(Ordering::Relaxed) {
        set_all_hidden(app, false)?;
    }
    open_window(app, &note, focus)?;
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
        let make = |generation| Arc::new(SurfaceSlot {
            generation, z: AtomicI64::new(0), presentation: Mutex::new(Presentation::default()),
        });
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
        let slot = Arc::new(SurfaceSlot {
            generation: 1, z: AtomicI64::new(0), presentation: Mutex::new(Presentation::default()),
        });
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
        let slot = Arc::new(SurfaceSlot {
            generation, z: AtomicI64::new(0), presentation: Mutex::new(Presentation::default()),
        });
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
    fn restore_cancels_on_transition_and_ready_wins_over_expired_deadline() {
        let now = Instant::now();
        let (pending, slot) = restore_pending("test-restore-bound-transition", 1, now - RESTORE_READY_TIMEOUT);
        let mut queue = RestoreQueue { requested: true, bounded: true, failed: false, pending: vec![pending] };
        assert_eq!(queue.gate(now, RESTORE_CONCURRENCY, true), RestoreGate::Cancelled);
        assert_eq!(queue.pending.len(), 1);
        slot.presentation.lock().unwrap().ready = true;
        assert_eq!(queue.gate(now, 1, false), RestoreGate::Available, "a completed surface is not a timeout");
        assert!(queue.pending.is_empty());
        forget_surface("test-restore-bound-transition", &slot);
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
        let slot = Arc::new(SurfaceSlot {
            generation: 1, z: AtomicI64::new(0), presentation: Mutex::new(Presentation::default()),
        });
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
}
