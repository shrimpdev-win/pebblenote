use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, Monitor, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};

use crate::clipboard::paste;
use crate::db::settings;
use crate::error::AppResult;
use crate::state::AppState;

pub const LABEL: &str = "flyout";
/// Default client size matches the visible panel; resize targets sit inside its rim.
const WIDTH: f64 = 396.0;
const HEIGHT: f64 = 616.0;
const MIN_WIDTH: f64 = 320.0;
const MIN_HEIGHT: f64 = 360.0;
const EDGE_GAP: f64 = 4.0;
/// Movement and resizing share one timer and one atomic settings write after settling.
const GEOMETRY_SAVE_DELAY: std::time::Duration = std::time::Duration::from_millis(400);
/// Pin controls only z-order. Both pinned and unpinned windows stay open until explicitly closed.
static PINNED: AtomicBool = AtomicBool::new(false);
/// Last native placement, used to distinguish programmatic moves from a user drag.
static PLACED_AT: Mutex<Option<(i32, i32)>> = Mutex::new(None);
/// User-selected runtime position. None retains the cursor-monitor default after reset.
static POSITION_OVERRIDE: Mutex<Option<(i32, i32)>> = Mutex::new(None);
static APPLIED_MINIMUM: Mutex<Option<[f64; 2]>> = Mutex::new(None);
/// Bumped on every geometry event so only the latest pending save acts.
static GEOMETRY_GEN: AtomicU64 = AtomicU64::new(0);
/// Serializes reset and the final database write; never held across native window calls.
static GEOMETRY_WRITE: Mutex<()> = Mutex::new(());

fn is_foreground(window: &WebviewWindow) -> bool {
    use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    window.hwnd().is_ok_and(|h| h.0 as isize == unsafe { GetForegroundWindow() }.0 as isize)
}

/// Creates the flyout hidden at startup so showing it is instant (PRD §5: ≤ 100 ms).
pub fn create(app: &AppHandle) -> tauri::Result<()> {
    let (pinned, saved_size, saved_pos) = match app.state::<AppState>().pool.get() {
        Ok(conn) => (
            settings::get_or(&conn, settings::FLYOUT_PINNED, false).unwrap_or(false),
            settings::get_or(&conn, settings::FLYOUT_SIZE, [WIDTH, HEIGHT]).unwrap_or([WIDTH, HEIGHT]),
            settings::get::<[i32; 2]>(&conn, settings::FLYOUT_POS).ok().flatten().map(|[x, y]| (x, y)),
        ),
        Err(error) => {
            log::warn!("read flyout geometry: {error}");
            (false, [WIDTH, HEIGHT], None)
        }
    };
    let area = target_monitor(app, saved_pos).map(|m| WorkArea::from_monitor(&m));
    let size = normalize_size(saved_size, area.map_or([WIDTH, HEIGHT], |a| a.logical_size()));
    let minimum = minimum_size(area.map_or([WIDTH, HEIGHT], |a| a.logical_size()));
    *PLACED_AT.lock().unwrap() = saved_pos;
    *POSITION_OVERRIDE.lock().unwrap() = saved_pos;
    *APPLIED_MINIMUM.lock().unwrap() = Some(minimum);
    let builder = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("index.html".into()));
    #[cfg(feature = "native-validation")]
    let builder = if crate::validation::bare_flyout::enabled() {
        builder.on_web_resource_request(crate::validation::bare_flyout::response)
    } else {
        builder
    };
    let window = builder
        .title(crate::i18n::t("title.flyout"))
        .inner_size(size[0], size[1])
        .min_inner_size(minimum[0], minimum[1])
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .resizable(true)
        .maximizable(false)
        // There is no taskbar button to restore it from, so Win+Down and Win+M must not
        // minimize it.
        .minimizable(false)
        .always_on_top(pinned)
        .skip_taskbar(true)
        .visible(false)
        .focused(false)
        .additional_browser_args(crate::webview_memory::BROWSER_ARGS)
        .on_page_load(|window, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Finished && !window.is_visible().unwrap_or(true) {
                crate::webview_memory::settle_low(&window);
            }
        })
        .build()?;
    crate::webview_memory::watch_process_failure(&window);
    crate::tray::apply_window_icon(app, &window);
    crate::webview_memory::controller_visibility(&window, false);
    crate::webview_memory::attach(&window, false);

    PINNED.store(pinned, Ordering::Relaxed);

    let handle = window.clone();
    let app_handle = app.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            // Alt+F4 closes the panel without destroying the pre-created window.
            api.prevent_close();
            hide_window(&handle);
        }
        WindowEvent::Moved(pos) => {
            on_moved(&app_handle, &handle, (pos.x, pos.y));
            crate::tag_panel::reposition_if_open(&app_handle);
        }
        WindowEvent::Resized(size) if size.width != 0 && size.height != 0 => {
            schedule_geometry_save(&app_handle, &handle);
            crate::tag_panel::reposition_if_open(&app_handle);
        }
        // Tao applies the DPI-suggested physical size after this event. Read size and
        // scale together only after it settles, not inside this callback.
        WindowEvent::ScaleFactorChanged { .. } => schedule_geometry_save(&app_handle, &handle),
        _ => {}
    });
    Ok(())
}

pub fn is_pinned() -> bool {
    PINNED.load(Ordering::Relaxed)
}

pub fn remember_target(app: &AppHandle) {
    paste::remember_foreground(&app.state::<AppState>(), |hwnd| note_window(app, hwnd).is_some());
}

/// Record the runtime location immediately so a quick hide/reopen keeps the last drag.
fn on_moved(app: &AppHandle, window: &WebviewWindow, pos: (i32, i32)) {
    if !window.is_visible().unwrap_or(false) || window.is_minimized().unwrap_or(false) {
        return;
    }
    let mut placed = PLACED_AT.lock().unwrap();
    if *placed == Some(pos) { return; }
    *placed = Some(pos);
    drop(placed);
    *POSITION_OVERRIDE.lock().unwrap() = Some(pos);
    schedule_geometry_save(app, window);
}

fn schedule_geometry_save(app: &AppHandle, window: &WebviewWindow) {
    if !window.is_visible().unwrap_or(false) || window.is_minimized().unwrap_or(false) {
        return;
    }
    let generation = GEOMETRY_GEN.fetch_add(1, Ordering::Relaxed) + 1;
    let (app, window) = (app.clone(), window.clone());
    crate::stickies::schedule_flyout_position(GEOMETRY_SAVE_DELAY, move || {
        if GEOMETRY_GEN.load(Ordering::Relaxed) != generation { return; }
        let (tx, rx) = std::sync::mpsc::channel();
        let (ui_app, ui_window) = (app.clone(), window.clone());
        // Read scale/size together and constrain on the UI queue after Tao's DPI work.
        // Neither a DB connection nor a geometry mutex is held while waiting for UI.
        if window.run_on_main_thread(move || {
            let result = (|| -> AppResult<Option<(u64, GeometrySnapshot)>> {
                if GEOMETRY_GEN.load(Ordering::Relaxed) != generation { return Ok(None); }
                let Some(snapshot) = geometry_snapshot(&ui_app, &ui_window) else { return Ok(None) };
                place(&ui_window, snapshot.placement)?;
                // Synchronous correction events may schedule a newer save. They describe
                // this same settled snapshot, so it is safe to save at their generation.
                let generation = GEOMETRY_GEN.load(Ordering::Relaxed);
                Ok(Some((generation, snapshot)))
            })();
            let _ = tx.send(result);
        }).is_err() { return; }
        let result = match rx.recv_timeout(std::time::Duration::from_secs(5)) {
            Ok(result) => result,
            Err(error) => {
                log::warn!("read flyout geometry: {error}");
                return;
            }
        };
        let saved = (|| -> AppResult<()> {
            let Some((generation, snapshot)) = result? else { return Ok(()) };
            let _guard = GEOMETRY_WRITE.lock().unwrap();
            if GEOMETRY_GEN.load(Ordering::Relaxed) != generation { return Ok(()); }
            persist_geometry(&*app.state::<AppState>().pool.get()?, snapshot.saved_position, snapshot.placement.size)
        })();
        if let Err(error) = saved { log::warn!("save flyout geometry: {error}"); }
    });
}

#[derive(Clone, Copy)]
struct GeometrySnapshot {
    placement: Placement,
    saved_position: Option<(i32, i32)>,
}

fn geometry_snapshot(app: &AppHandle, window: &WebviewWindow) -> Option<GeometrySnapshot> {
    // Hidden is allowed: the user may close the flyout before the debounce/quit flush.
    let size = current_size(window)?;
    let p = window.outer_position().ok()?;
    let monitor = target_monitor(app, Some((p.x, p.y)))?;
    let placement = fit_placement(WorkArea::from_monitor(&monitor), size, Some((p.x, p.y)));
    let saved_position = POSITION_OVERRIDE.lock().unwrap().map(|_| placement.position);
    Some(GeometrySnapshot { placement, saved_position })
}

/// Called by the existing normal-quit flush before app.exit, covering a resize in the
/// final debounce interval. A failure leaves the app open via its existing save flow.
pub fn flush_geometry(app: &AppHandle) -> AppResult<()> {
    let Some(window) = window(app) else { return Ok(()) };
    let Some(snapshot) = geometry_snapshot(app, &window) else { return Ok(()) };
    let _guard = GEOMETRY_WRITE.lock().unwrap();
    GEOMETRY_GEN.fetch_add(1, Ordering::Relaxed);
    persist_geometry(&*app.state::<AppState>().pool.get()?, snapshot.saved_position, snapshot.placement.size)
}

/// Fast best-effort geometry flush for OS session termination (`WM_ENDSESSION` / exit).
/// Uses a short pool timeout and non-blocking lock acquisition so the UI thread never stalls.
pub fn flush_geometry_best_effort(app: &AppHandle) {
    let Some(window) = window(app) else { return };
    let Some(snapshot) = geometry_snapshot(app, &window) else { return };
    let Ok(guard) = GEOMETRY_WRITE.try_lock() else {
        log::warn!("session exit flyout geometry flush: write lock busy");
        return;
    };
    GEOMETRY_GEN.fetch_add(1, Ordering::Relaxed);
    match app.state::<AppState>().pool.get_timeout(std::time::Duration::from_millis(200)) {
        Ok(conn) => {
            if let Err(error) = persist_geometry(&conn, snapshot.saved_position, snapshot.placement.size) {
                log::warn!("session exit flyout geometry flush: {error}");
            }
        }
        Err(error) => {
            log::warn!("session exit flyout geometry flush pool: {error}");
        }
    }
    drop(guard);
}

fn persist_geometry(conn: &r2d2_sqlite::rusqlite::Connection, position: Option<(i32, i32)>, size: [f64; 2]) -> AppResult<()> {
    if size.iter().any(|value| !value.is_finite() || *value <= 0.0) {
        return Err(crate::error::AppError::Other("Invalid clipboard window size".into()));
    }
    let tx = conn.unchecked_transaction()?;
    if let Some((x, y)) = position {
        settings::set(&tx, settings::FLYOUT_POS, &[x, y])?;
    } else {
        settings::remove(&tx, settings::FLYOUT_POS)?;
    }
    settings::set(&tx, settings::FLYOUT_SIZE, &size)?;
    tx.commit()?;
    Ok(())
}

fn window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window(LABEL)
}

fn hide_window(window: &WebviewWindow) {
    crate::tag_panel::close_if_open(window.app_handle());
    if window.is_visible().unwrap_or(false)
        && window.hide().is_ok() {
            let _ = window.emit("flyout://hidden", ());
            crate::webview_memory::controller_visibility(window, false);
            crate::webview_memory::low(window);
        }
}

pub fn hide(app: &AppHandle) {
    if let Some(w) = window(app) {
        hide_window(&w);
    }
}

pub fn toggle(app: &AppHandle) {
    let Some(w) = window(app) else { return };
    if toggle_hides(w.is_visible().unwrap_or(false), w.is_minimized().unwrap_or(false), is_foreground(&w)) {
        hide_window(&w);
    } else {
        show(app);
    }
}

/// Only a flyout the user can see in front is closed. One behind another window comes
/// forward, and a minimized one, which Windows still reports as visible, is restored.
fn toggle_hides(visible: bool, minimized: bool, foreground: bool) -> bool {
    visible && !minimized && foreground
}

#[derive(Clone, Copy, Debug)]
struct WorkArea {
    position: (i32, i32),
    size: [u32; 2],
    scale: f64,
}

impl WorkArea {
    fn from_monitor(monitor: &Monitor) -> Self {
        let area = monitor.work_area();
        Self { position: (area.position.x, area.position.y), size: [area.size.width, area.size.height], scale: monitor.scale_factor() }
    }

    fn logical_size(self) -> [f64; 2] {
        [f64::from(self.size[0]) / self.scale, f64::from(self.size[1]) / self.scale]
    }
}

#[derive(Clone, Copy, Debug)]
struct Placement {
    position: (i32, i32),
    size: [f64; 2],
    physical_size: [u32; 2],
    minimum: [f64; 2],
}

fn minimum_size(available: [f64; 2]) -> [f64; 2] {
    [MIN_WIDTH.min(available[0].max(1.0)), MIN_HEIGHT.min(available[1].max(1.0))]
}

fn normalize_size(requested: [f64; 2], available: [f64; 2]) -> [f64; 2] {
    let minimum = minimum_size(available);
    let defaults = [WIDTH, HEIGHT];
    std::array::from_fn(|axis| {
        let value = if requested[axis].is_finite() && requested[axis] > 0.0 { requested[axis] } else { defaults[axis] };
        value.clamp(minimum[axis], available[axis].max(1.0))
    })
}

fn logical_size(physical: [u32; 2], scale: f64, minimized: bool) -> Option<[f64; 2]> {
    (!minimized && physical.iter().all(|&value| value > 0) && scale.is_finite() && scale > 0.0)
        .then(|| [f64::from(physical[0]) / scale, f64::from(physical[1]) / scale])
}

fn current_size(window: &WebviewWindow) -> Option<[f64; 2]> {
    let minimized = window.is_minimized().ok()?;
    let size = window.inner_size().ok()?;
    logical_size([size.width, size.height], window.scale_factor().ok()?, minimized)
}

/// Retain an accessible header on the same monitor; a disconnected location falls back
/// to the cursor monitor. Use i64 arithmetic so corrupt saved coordinates cannot overflow.
fn target_monitor(app: &AppHandle, position: Option<(i32, i32)>) -> Option<Monitor> {
    if let Some((x, y)) = position
        && let Some(monitor) = app.available_monitors().ok()?.into_iter().find(|monitor| {
            let area = monitor.work_area();
            let hx = i64::from(x) + (24.0 * monitor.scale_factor()).round() as i64;
            let hy = i64::from(y) + (16.0 * monitor.scale_factor()).round() as i64;
            hx >= i64::from(area.position.x) && hx < i64::from(area.position.x) + i64::from(area.size.width)
                && hy >= i64::from(area.position.y) && hy < i64::from(area.position.y) + i64::from(area.size.height)
        }) {
            return Some(monitor);
        }
    app.cursor_position().ok().and_then(|p| app.monitor_from_point(p.x, p.y).ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten())
}

fn fit_placement(area: WorkArea, requested: [f64; 2], position: Option<(i32, i32)>) -> Placement {
    let available = area.logical_size();
    let size = normalize_size(requested, available);
    let physical_size = [
        ((size[0] * area.scale).round() as u32).min(area.size[0]),
        ((size[1] * area.scale).round() as u32).min(area.size[1]),
    ];
    let gap = (EDGE_GAP * area.scale).round() as i64;
    let minimum = minimum_size(available);
    let max_x = i64::from(area.position.0) + i64::from(area.size[0]) - i64::from(physical_size[0]);
    let max_y = i64::from(area.position.1) + i64::from(area.size[1]) - i64::from(physical_size[1]);
    let (x, y) = position.map(|(x, y)| (i64::from(x), i64::from(y))).unwrap_or((max_x - gap, max_y - gap));
    let position = (
        x.clamp(i64::from(area.position.0), max_x).clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32,
        y.clamp(i64::from(area.position.1), max_y).clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32,
    );
    let size = [f64::from(physical_size[0]) / area.scale, f64::from(physical_size[1]) / area.scale];
    Placement { position, size, physical_size, minimum }
}

fn place(window: &WebviewWindow, placement: Placement) -> tauri::Result<()> {
    // Never hold a mutex across a native call: a synchronous Moved/Resized callback
    // may re-enter these handlers on the UI thread.
    *PLACED_AT.lock().unwrap() = Some(placement.position);
    let minimum_changed = *APPLIED_MINIMUM.lock().unwrap() != Some(placement.minimum);
    if minimum_changed {
        // Tao's min-size setter also reapplies the current size. Avoid a fresh native
        // resize/debounce cycle when this monitor's constraints did not change.
        window.set_min_size(Some(LogicalSize::new(placement.minimum[0], placement.minimum[1])))?;
        *APPLIED_MINIMUM.lock().unwrap() = Some(placement.minimum);
    }
    if window.outer_position().ok().map(|p| (p.x, p.y)) != Some(placement.position) {
        window.set_position(PhysicalPosition::new(placement.position.0, placement.position.1))?;
    }
    if window.inner_size().ok().map(|s| [s.width, s.height]) != Some(placement.physical_size) {
        // A physical target avoids using the previous monitor's scale during a move.
        window.set_size(PhysicalSize::new(placement.physical_size[0], placement.physical_size[1]))?;
    }
    Ok(())
}

fn constrain_window(app: &AppHandle, window: &WebviewWindow, reset_position: bool) -> tauri::Result<()> {
    let override_position = *POSITION_OVERRIDE.lock().unwrap();
    let position = if reset_position { None } else {
        override_position.or_else(|| window.is_visible().unwrap_or(false)
            .then(|| window.outer_position().ok().map(|p| (p.x, p.y))).flatten())
    };
    let Some(monitor) = target_monitor(app, position) else { return Ok(()) };
    let Some(size) = current_size(window) else { return Ok(()) };
    let placement = fit_placement(WorkArea::from_monitor(&monitor), size, position);
    place(window, placement)?;
    if !reset_position && override_position.is_some() {
        *POSITION_OVERRIDE.lock().unwrap() = Some(placement.position);
    }
    Ok(())
}

/// Shows the flyout where the user last moved it, otherwise at the bottom-right of the work
/// area on the monitor under the cursor.
pub fn show(app: &AppHandle) {
    #[cfg(feature = "native-validation")]
    crate::validation::record("flyout_show_begin", serde_json::json!({}));
    let Some(w) = window(app) else { return };
    let already_visible = w.is_visible().unwrap_or(false);
    remember_target(app);

    // Neither show nor set_focus restores a minimized window. Restore it before placement,
    // which has no usable size until then, and after remember_target, since it activates.
    if w.is_minimized().unwrap_or(false)
        && let Err(error) = w.unminimize()
    {
        log::warn!("restore minimized flyout: {error}");
    }

    // Also repair a visible window after a monitor/work-area change, without resetting
    // its list state or replacing the user's current runtime size with an older DB value.
    if let Err(error) = constrain_window(app, &w, false) {
        log::warn!("place flyout: {error}");
    }

    crate::webview_memory::normal(&w);
    crate::webview_memory::controller_visibility(&w, true);
    let _show_result = w.show();
    let _focus_result = w.set_focus();
    if !already_visible {
        crate::tag_panel::reset_filter(app);
    }
    let _ = w.emit("flyout://shown", serde_json::json!({ "reset": !already_visible }));
    #[cfg(feature = "native-validation")]
    crate::validation::record("flyout_visible", serde_json::json!({
        "showSucceeded":_show_result.is_ok(),"focusSucceeded":_focus_result.is_ok(),"visible":w.is_visible().ok()
    }));
}

/// Cursor position `(x, y)` when the mouse is outside the flyout window (a card dragged out of it,
/// PRD F3-11), or `None` if it is inside the flyout or unavailable.
pub fn cursor_outside_pos(app: &AppHandle) -> Option<(f64, f64)> {
    let (w, c) = (window(app)?, app.cursor_position().ok()?);
    let (p, s) = (w.outer_position().ok()?, w.outer_size().ok()?);
    let (cx, cy) = (c.x as i32, c.y as i32);
    let inside = cx >= p.x && cy >= p.y && cx < p.x + s.width as i32 && cy < p.y + s.height as i32;
    (!inside).then_some((c.x, c.y))
}

#[tauri::command]
pub fn flyout_pinned() -> bool {
    is_pinned()
}

/// Changes whether the flyout stays above other windows; visibility is independent of pinning.
#[tauri::command]
pub fn flyout_set_pinned(app: AppHandle, state: tauri::State<'_, AppState>, pinned: bool) -> AppResult<bool> {
    let window = window(&app).ok_or_else(|| crate::error::AppError::Other("Clipboard window unavailable".into()))?;
    persist_pinned(&*state.pool.get()?, &PINNED, pinned, |value| {
        window.set_always_on_top(value)?;
        crate::tag_panel::sync_pinned(&app, value);
        Ok(())
    })?;
    Ok(pinned)
}

fn persist_pinned(
    conn: &r2d2_sqlite::rusqlite::Connection,
    current: &AtomicBool,
    pinned: bool,
    mut apply_topmost: impl FnMut(bool) -> AppResult<()>,
) -> AppResult<()> {
    let previous = current.load(Ordering::Relaxed);
    apply_topmost(pinned)?;
    if let Err(error) = settings::set(conn, settings::FLYOUT_PINNED, &pinned) {
        if let Err(rollback) = apply_topmost(previous) {
            log::error!("restore flyout z-order after settings failure: {rollback}");
        }
        return Err(error);
    }
    current.store(pinned, Ordering::Relaxed);
    Ok(())
}

/// Forgets the dragged position and moves the flyout back to the default corner.
#[tauri::command]
pub fn flyout_reset_position(app: AppHandle, state: tauri::State<'_, AppState>) -> AppResult<()> {
    let Some(w) = window(&app) else { return Ok(()) };
    let Some(size) = current_size(&w) else { return Ok(()) };
    {
        let _guard = GEOMETRY_WRITE.lock().unwrap();
        GEOMETRY_GEN.fetch_add(1, Ordering::Relaxed);
        // Atomic: a failed reset retains both the old position and the old saved size.
        // A successful reset also saves a resize whose 400ms debounce was still pending.
        persist_geometry(&*state.pool.get()?, None, size)?;
        *POSITION_OVERRIDE.lock().unwrap() = None;
    }
    constrain_window(&app, &w, true)?;
    Ok(())
}

/// Our sticky-note window with this top-level HWND, if any.
fn note_window(app: &AppHandle, hwnd: isize) -> Option<WebviewWindow> {
    app.webview_windows()
        .into_iter()
        .find(|(label, w)| label.starts_with("note-") && w.hwnd().is_ok_and(|h| h.0 as isize == hwnd))
        .map(|(_, w)| w)
}

/// Pastes the clipboard into the window that was active before the flyout opened (PRD F3-7).
///
/// The flyout stays open while the target receives keyboard focus. When the paste can't
/// be delivered (no target, elevated target under UIPI, activation refused) the flyout stays
/// visible and false is returned so it can tell the user to press Ctrl+V themselves.
pub fn paste_into_previous(app: &AppHandle) -> bool {
    let state = app.state::<AppState>();
    let Some(hwnd) = paste::usable_target(&state) else { return false };
    let activated = match note_window(app, hwnd.0 as isize) {
        // Tauri's focus also moves keyboard focus into the note's webview.
        Some(note) => {
            crate::webview_memory::normal(&note);
            note.set_focus().is_ok() && paste::wait_foreground(hwnd)
        }
        None => paste::activate(hwnd),
    };
    if !activated {
        log::info!("paste target refused activation; falling back to manual paste");
        return false;
    }
    if paste::send_paste(hwnd) {
        return true;
    }
    log::warn!("SendInput did not deliver Ctrl+V");
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn toggle_closes_only_a_flyout_that_is_actually_in_front() {
        assert!(toggle_hides(true, false, true));
        assert!(!toggle_hides(true, false, false), "behind another window: bring forward");
        assert!(!toggle_hides(true, true, false), "minimized: restore");
        assert!(!toggle_hides(true, true, true), "minimized but still foreground: restore");
        assert!(!toggle_hides(false, false, false), "hidden: show");
    }

    #[test]
    fn logical_resize_rejects_minimized_zero_and_invalid_scale() {
        assert_eq!(logical_size([900, 1050], 1.5, false), Some([600.0, 700.0]));
        for (size, scale, minimized) in [
            ([0, 900], 1.0, false), ([900, 0], 1.0, false),
            ([900, 900], 0.0, false), ([900, 900], f64::NAN, false),
            ([900, 900], 1.5, true),
        ] {
            assert_eq!(logical_size(size, scale, minimized), None);
        }
    }

    #[test]
    fn size_and_position_fit_negative_origin_dpi_and_small_work_areas() {
        let area = WorkArea { position: (-1920, -200), size: [1920, 1080], scale: 1.5 };
        let normal = fit_placement(area, [600.0, 700.0], None);
        assert_eq!(normal.physical_size, [900, 1050]);
        assert_eq!(normal.position, (-906, -176));
        assert_eq!(normal.size, [600.0, 700.0]);
        let oversized = fit_placement(area, [f64::MAX, 9000.0], Some((i32::MAX, i32::MIN)));
        assert_eq!(oversized.physical_size, area.size);
        assert_eq!(oversized.position, area.position);
        let small = WorkArea { position: (200, 100), size: [400, 300], scale: 2.0 };
        let fitted = fit_placement(small, [1.0, 1.0], None);
        assert_eq!(fitted.minimum, [200.0, 150.0]);
        assert_eq!(fitted.size, [200.0, 150.0]);
        assert_eq!(fitted.position, small.position);
        assert_eq!(normalize_size([1.0, 1.0], [1920.0, 1080.0]), [MIN_WIDTH, MIN_HEIGHT]);
        assert_eq!(normalize_size([f64::NAN, -20.0], [1920.0, 1080.0]), [WIDTH, HEIGHT]);
        // Position reset changes only the placement, preserving a custom size.
        assert_eq!(fit_placement(area, normal.size, Some((-1800, -100))).size, normal.size);
    }

    #[test]
    fn geometry_roundtrip_reset_and_failure_preserve_size_and_position_atomically() {
        let mut conn = r2d2_sqlite::rusqlite::Connection::open_in_memory().unwrap();
        crate::db::migrations::run(&mut conn).unwrap();
        persist_geometry(&conn, Some((-200, 40)), [640.0, 720.0]).unwrap();
        assert_eq!(settings::get::<[f64; 2]>(&conn, settings::FLYOUT_SIZE).unwrap(), Some([640.0, 720.0]));
        // Reset saves an immediately preceding resize and removes only the position override.
        persist_geometry(&conn, None, [700.0, 800.0]).unwrap();
        assert_eq!(settings::get::<[i32; 2]>(&conn, settings::FLYOUT_POS).unwrap(), None);
        assert_eq!(settings::get::<[f64; 2]>(&conn, settings::FLYOUT_SIZE).unwrap(), Some([700.0, 800.0]));
        persist_geometry(&conn, Some((12, 34)), [700.0, 800.0]).unwrap();
        conn.execute_batch(
            "CREATE TRIGGER reject_geometry BEFORE UPDATE ON settings WHEN NEW.key='flyout_size'
             BEGIN SELECT RAISE(ABORT, 'synthetic geometry failure'); END;",
        ).unwrap();
        assert!(persist_geometry(&conn, None, [800.0, 900.0]).is_err());
        assert_eq!(settings::get::<[i32; 2]>(&conn, settings::FLYOUT_POS).unwrap(), Some([12, 34]));
        assert_eq!(settings::get::<[f64; 2]>(&conn, settings::FLYOUT_SIZE).unwrap(), Some([700.0, 800.0]));
        for size in [[0.0, 700.0], [600.0, f64::NAN], [f64::INFINITY, 700.0]] {
            assert!(persist_geometry(&conn, None, size).is_err());
        }
        conn.execute_batch("DROP TRIGGER reject_geometry").unwrap();
        persist_geometry(&conn, None, [800.0, 900.0]).unwrap();
        assert_eq!(settings::get::<[f64; 2]>(&conn, settings::FLYOUT_SIZE).unwrap(), Some([800.0, 900.0]));
    }

    #[test]
    fn failed_pin_write_keeps_runtime_and_saved_values_in_agreement() {
        let mut conn = r2d2_sqlite::rusqlite::Connection::open_in_memory().unwrap();
        crate::db::migrations::run(&mut conn).unwrap();
        let current = AtomicBool::new(false);
        let topmost = std::cell::Cell::new(false);
        let apply = |value| { topmost.set(value); Ok(()) };
        persist_pinned(&conn, &current, true, apply).unwrap();
        assert!(current.load(Ordering::Relaxed));
        assert!(topmost.get());
        assert_eq!(settings::get::<bool>(&conn, settings::FLYOUT_PINNED).unwrap(), Some(true));
        conn.execute_batch(
            "CREATE TRIGGER reject_pin BEFORE UPDATE ON settings
             BEGIN SELECT RAISE(ABORT, 'synthetic settings failure'); END;",
        ).unwrap();
        assert!(persist_pinned(&conn, &current, false, apply).is_err());
        assert!(current.load(Ordering::Relaxed));
        assert!(topmost.get());
        assert_eq!(settings::get::<bool>(&conn, settings::FLYOUT_PINNED).unwrap(), Some(true));
        conn.execute_batch("DROP TRIGGER reject_pin").unwrap();
        persist_pinned(&conn, &current, false, apply).unwrap();
        assert!(!current.load(Ordering::Relaxed));
        assert!(!topmost.get());
        assert_eq!(settings::get::<bool>(&conn, settings::FLYOUT_PINNED).unwrap(), Some(false));
    }

    #[test]
    fn rejected_topmost_change_does_not_change_saved_or_reported_pin() {
        let mut conn = r2d2_sqlite::rusqlite::Connection::open_in_memory().unwrap();
        crate::db::migrations::run(&mut conn).unwrap();
        settings::set(&conn, settings::FLYOUT_PINNED, &false).unwrap();
        let current = AtomicBool::new(false);
        let result = persist_pinned(&conn, &current, true, |_| {
            Err(crate::error::AppError::Other("synthetic native failure".into()))
        });
        assert!(result.is_err());
        assert!(!current.load(Ordering::Relaxed));
        assert_eq!(settings::get::<bool>(&conn, settings::FLYOUT_PINNED).unwrap(), Some(false));
    }
}
