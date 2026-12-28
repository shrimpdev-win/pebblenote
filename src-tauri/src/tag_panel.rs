//! Frameless companion side popups beside the clipboard flyout:
//! - `tagpanel`: tag filter & manager popup
//! - `bulkpanel`: multi-select batch action popup
//!
//! Both share one jitter-free Win32 placement engine: moving or resizing `flyout` repositions the
//! active companion panel with a single `SetWindowPos(..., SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE)`
//! call and side-flip hysteresis, never resizing the companion window during drags.

use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::UI::WindowsAndMessaging::{
    GA_ROOTOWNER, GetAncestor, GetForegroundWindow, GetWindowRect, SW_SHOWNOACTIVATE,
    SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER, SetWindowPos, ShowWindow,
};

use crate::db::settings;
use crate::error::{AppError, AppResult};
use crate::state::AppState;

pub const LABEL: &str = "tagpanel";
pub const BULK_LABEL: &str = "bulkpanel";

const GAP: f64 = 8.0;
const FLIP_HYSTERESIS_LOGICAL: f64 = 24.0;
const TAG_INITIAL: (f64, f64) = (284.0, 440.0);
const TAG_MIN: (f64, f64) = (240.0, 200.0);
const TAG_MAX: (f64, f64) = (440.0, 900.0);
const BULK_INITIAL: (f64, f64) = (276.0, 368.0);
const BULK_MIN: (f64, f64) = (260.0, 260.0);
const BULK_MAX: (f64, f64) = (360.0, 640.0);
const WATCH_EVERY: Duration = Duration::from_millis(120);
const FRONT_GRACE: Duration = Duration::from_millis(1500);

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TagFilter {
    #[serde(default)]
    pub tag_ids: Vec<i64>,
    #[serde(default)]
    pub untagged_only: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BulkState {
    pub active: bool,
    pub count: usize,
    pub available: usize,
    pub busy: bool,
    #[serde(default)]
    pub selected_ids: Vec<i64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Side {
    Right,
    Left,
}

#[derive(Clone, Copy, Debug, Default)]
struct PanelPlacementState {
    side: Option<Side>,
    last_pos: Option<(i32, i32)>,
}

static TAG_TOKEN: Mutex<Option<u64>> = Mutex::new(None);
static BULK_TOKEN: Mutex<Option<u64>> = Mutex::new(None);
static NEXT: AtomicU64 = AtomicU64::new(1);
static TAG_PLACEMENT: Mutex<PanelPlacementState> = Mutex::new(PanelPlacementState {
    side: None,
    last_pos: None,
});
static BULK_PLACEMENT: Mutex<PanelPlacementState> = Mutex::new(PanelPlacementState {
    side: None,
    last_pos: None,
});
static FILTER: Mutex<TagFilter> = Mutex::new(TagFilter {
    tag_ids: Vec::new(),
    untagged_only: false,
});
static BULK_STATE: Mutex<BulkState> = Mutex::new(BulkState {
    active: false,
    count: 0,
    available: 0,
    busy: false,
    selected_ids: Vec::new(),
});

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Rect {
    x: i32,
    y: i32,
    w: i32,
    h: i32,
}

/// Right of the flyout when it fits, otherwise left, otherwise against the roomier edge.
/// Keeps `preferred` side across small drags near monitor edges (`hysteresis`) to prevent flip-flop.
fn place_with_side(
    anchor: Rect,
    want: (i32, i32),
    area: Rect,
    gap: i32,
    preferred: Option<Side>,
    hysteresis: i32,
) -> (Rect, Side) {
    let w = want.0.min((area.w - 2 * gap).max(1)).max(1);
    let h = want.1.min((area.h - 2 * gap).max(1)).max(1);
    let (area_right, anchor_right) = (area.x + area.w, anchor.x + anchor.w);
    let right_x = anchor_right + gap;
    let left_x = anchor.x - gap - w;
    let fits_right = right_x + w <= area_right - gap;
    let fits_left = left_x >= area.x + gap;

    let (x, side) = match preferred {
        Some(Side::Right) if fits_right => (right_x, Side::Right),
        Some(Side::Left) if fits_left => (left_x, Side::Left),
        Some(Side::Right) if !fits_left && (right_x + w <= area_right + hysteresis) => {
            ((area_right - gap - w).max(area.x + gap), Side::Right)
        }
        Some(Side::Left) if !fits_right && (left_x >= area.x - hysteresis) => {
            (area.x + gap, Side::Left)
        }
        _ if fits_right => (right_x, Side::Right),
        _ if fits_left => (left_x, Side::Left),
        _ if area_right - anchor_right >= anchor.x - area.x => (area_right - gap - w, Side::Right),
        _ => (area.x + gap, Side::Left),
    };

    let top = area.y + gap;
    let y = anchor.y.clamp(top, (area.y + area.h - gap - h).max(top));
    (Rect { x, y, w, h }, side)
}

fn current_token(slot: &Mutex<Option<u64>>) -> Option<u64> {
    *slot.lock().unwrap_or_else(|e| e.into_inner())
}

fn forget(slot: &Mutex<Option<u64>>, token: u64) {
    let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
    if *guard == Some(token) {
        *guard = None;
    }
}

fn reset_placement(slot: &Mutex<PanelPlacementState>) {
    *slot.lock().unwrap_or_else(|e| e.into_inner()) = PanelPlacementState::default();
}

fn announce_tag_state(app: &AppHandle, open: bool) {
    let _ = app.emit("tagpanel://state", serde_json::json!({ "open": open }));
}

fn announce_bulk_done(app: &AppHandle) {
    let _ = app.emit("bulkpanel://action", serde_json::json!({ "action": "done" }));
}

fn close_tag_window(app: &AppHandle, window: &WebviewWindow) {
    *TAG_TOKEN.lock().unwrap_or_else(|e| e.into_inner()) = None;
    reset_placement(&TAG_PLACEMENT);
    if let Err(error) = window.destroy() {
        log::warn!("close tag panel: {error}");
    }
    announce_tag_state(app, false);
}

fn close_bulk_window(app: &AppHandle, window: &WebviewWindow, notify_done: bool) {
    *BULK_TOKEN.lock().unwrap_or_else(|e| e.into_inner()) = None;
    reset_placement(&BULK_PLACEMENT);
    if let Err(error) = window.destroy() {
        log::warn!("close bulk panel: {error}");
    }
    if notify_done {
        let mut guard = BULK_STATE.lock().unwrap_or_else(|e| e.into_inner());
        guard.active = false;
        guard.count = 0;
        guard.selected_ids.clear();
        drop(guard);
        announce_bulk_done(app);
    }
}

pub(crate) fn close_if_open(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(LABEL) {
        close_tag_window(app, &window);
    } else {
        let had = TAG_TOKEN.lock().unwrap_or_else(|e| e.into_inner()).take().is_some();
        reset_placement(&TAG_PLACEMENT);
        if had {
            announce_tag_state(app, false);
        }
    }
    close_bulk_if_open(app, false);
}

fn close_tag_only(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(LABEL) {
        close_tag_window(app, &window);
    } else {
        let had = TAG_TOKEN.lock().unwrap_or_else(|e| e.into_inner()).take().is_some();
        reset_placement(&TAG_PLACEMENT);
        if had {
            announce_tag_state(app, false);
        }
    }
}

fn close_bulk_if_open(app: &AppHandle, notify_done: bool) {
    if let Some(window) = app.get_webview_window(BULK_LABEL) {
        close_bulk_window(app, &window, notify_done);
    } else {
        let had = BULK_TOKEN.lock().unwrap_or_else(|e| e.into_inner()).take().is_some();
        reset_placement(&BULK_PLACEMENT);
        if had && notify_done {
            announce_bulk_done(app);
        }
    }
}

pub(crate) fn reset_filter(app: &AppHandle) {
    let next = TagFilter::default();
    let changed = {
        let mut guard = FILTER.lock().unwrap_or_else(|e| e.into_inner());
        let differs = *guard != next;
        *guard = next.clone();
        differs
    };
    if changed {
        let _ = app.emit("tagpanel://filter", &next);
    }
}

/// Remove a deleted tag id from the active filter so neither window keeps a stale selection.
pub(crate) fn prune_deleted_tag(app: &AppHandle, tag_id: i64) {
    let updated = {
        let mut guard = FILTER.lock().unwrap_or_else(|e| e.into_inner());
        let before = guard.tag_ids.len();
        guard.tag_ids.retain(|&id| id != tag_id);
        (guard.tag_ids.len() != before).then(|| guard.clone())
    };
    if let Some(filter) = updated {
        let _ = app.emit("tagpanel://filter", &filter);
    }
}

fn monitor_work_area(flyout: &WebviewWindow) -> AppResult<(Rect, f64)> {
    let scale = flyout.scale_factor()?;
    let monitor = flyout
        .current_monitor()?
        .or(flyout.primary_monitor()?)
        .ok_or_else(|| AppError::Other("no monitor for companion panel".into()))?;
    let area = monitor.work_area();
    Ok((
        Rect {
            x: area.position.x,
            y: area.position.y,
            w: area.size.width as i32,
            h: area.size.height as i32,
        },
        scale,
    ))
}

fn compute_target(
    flyout: &WebviewWindow,
    anchor_pos: Option<(i32, i32)>,
    want_physical: (i32, i32),
    placement_slot: &Mutex<PanelPlacementState>,
) -> AppResult<(Rect, Side)> {
    let (area, scale) = monitor_work_area(flyout)?;
    let (ax, ay) = match anchor_pos {
        Some(pos) => pos,
        None => {
            let p = flyout.outer_position()?;
            (p.x, p.y)
        }
    };
    let outer = flyout.outer_size()?;
    let px = |logical: f64| (logical * scale).round() as i32;
    let preferred = placement_slot.lock().unwrap_or_else(|e| e.into_inner()).side;
    Ok(place_with_side(
        Rect {
            x: ax,
            y: ay,
            w: outer.width as i32,
            h: outer.height as i32,
        },
        want_physical,
        area,
        px(GAP),
        preferred,
        px(FLIP_HYSTERESIS_LOGICAL),
    ))
}

/// Applies both size and position atomically in one Win32 `SetWindowPos` call (used on open / fit).
fn apply_size_and_position(
    window: &WebviewWindow,
    target: Rect,
    side: Side,
    placement_slot: &Mutex<PanelPlacementState>,
) -> AppResult<()> {
    let hwnd = window.hwnd()?;
    unsafe {
        SetWindowPos(
            hwnd,
            None,
            target.x,
            target.y,
            target.w.max(1),
            target.h.max(1),
            SWP_NOZORDER | SWP_NOACTIVATE,
        )
    }
    .map_err(|e| AppError::Other(e.to_string()))?;
    let mut state = placement_slot.lock().unwrap_or_else(|e| e.into_inner());
    state.side = Some(side);
    state.last_pos = Some((target.x, target.y));
    Ok(())
}

/// Moves an already-sized companion panel beside `flyout` WITHOUT changing its size.
/// Uses exact Win32 `GetWindowRect` + single `SetWindowPos(..., SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE)`
/// so dragging never triggers ResizeObserver or DWM frame bounce.
fn move_only(
    flyout: &WebviewWindow,
    panel: &WebviewWindow,
    placement_slot: &Mutex<PanelPlacementState>,
) {
    if !panel.is_visible().unwrap_or(false) {
        return;
    }
    let (Ok(fly_hwnd), Ok(pan_hwnd)) = (flyout.hwnd(), panel.hwnd()) else { return };
    let (mut fly_rc, mut pan_rc) = (RECT::default(), RECT::default());
    if unsafe { GetWindowRect(fly_hwnd, &mut fly_rc) }.is_err()
        || unsafe { GetWindowRect(pan_hwnd, &mut pan_rc) }.is_err()
    {
        return;
    }
    let pan_w = pan_rc.right - pan_rc.left;
    let pan_h = pan_rc.bottom - pan_rc.top;
    if pan_w <= 0 || pan_h <= 0 {
        return;
    }
    let Ok((area, scale)) = monitor_work_area(flyout) else { return };
    let px = |logical: f64| (logical * scale).round() as i32;
    let preferred = placement_slot.lock().unwrap_or_else(|e| e.into_inner()).side;
    let (target, side) = place_with_side(
        Rect {
            x: fly_rc.left,
            y: fly_rc.top,
            w: (fly_rc.right - fly_rc.left).max(1),
            h: (fly_rc.bottom - fly_rc.top).max(1),
        },
        (pan_w, pan_h),
        area,
        px(GAP),
        preferred,
        px(FLIP_HYSTERESIS_LOGICAL),
    );
    {
        let state = placement_slot.lock().unwrap_or_else(|e| e.into_inner());
        if state.last_pos == Some((target.x, target.y)) {
            return;
        }
    }
    if unsafe {
        SetWindowPos(
            pan_hwnd,
            None,
            target.x,
            target.y,
            0,
            0,
            SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
        )
    }
    .is_ok()
    {
        let mut state = placement_slot.lock().unwrap_or_else(|e| e.into_inner());
        state.side = Some(side);
        state.last_pos = Some((target.x, target.y));
    }
}

/// Keeps any open companion panel (`tagpanel` or `bulkpanel`) smoothly anchored beside `flyout`.
pub(crate) fn reposition_if_open(app: &AppHandle) {
    let Some(flyout) = app.get_webview_window(crate::flyout::LABEL) else { return };
    if !flyout.is_visible().unwrap_or(false) {
        return;
    }
    if let Some(panel) = app.get_webview_window(LABEL) {
        move_only(&flyout, &panel, &TAG_PLACEMENT);
    }
    if let Some(panel) = app.get_webview_window(BULK_LABEL) {
        move_only(&flyout, &panel, &BULK_PLACEMENT);
    }
}

/// Keeps the bulk companion panel's always-on-top z-order synchronized with the flyout.
pub(crate) fn sync_pinned(app: &AppHandle, pinned: bool) {
    if let Some(panel) = app.get_webview_window(BULK_LABEL) {
        let _ = panel.set_always_on_top(pinned);
    }
}

fn belongs_to(foreground: HWND, owner_raw: isize) -> bool {
    if foreground.is_invalid() || owner_raw == 0 {
        return false;
    }
    let owner = HWND(owner_raw as *mut _);
    foreground == owner || unsafe { GetAncestor(foreground, GA_ROOTOWNER) } == owner
}

fn pair_in_front(panel_hwnd: isize, flyout_hwnd: isize) -> bool {
    let foreground = unsafe { GetForegroundWindow() };
    belongs_to(foreground, panel_hwnd) || belongs_to(foreground, flyout_hwnd)
}

async fn pause(duration: Duration) {
    let _ = tauri::async_runtime::spawn_blocking(move || std::thread::sleep(duration)).await;
}

fn watch_tag(app: AppHandle, window: WebviewWindow, token: u64) {
    let Ok(panel_hwnd) = window.hwnd().map(|hwnd| hwnd.0 as isize) else { return };
    let flyout_hwnd = app
        .get_webview_window(crate::flyout::LABEL)
        .and_then(|w| w.hwnd().ok())
        .map(|hwnd| hwnd.0 as isize)
        .unwrap_or(0);
    tauri::async_runtime::spawn(async move {
        let (started, mut seen_front, mut away) = (Instant::now(), false, 0u8);
        loop {
            pause(WATCH_EVERY).await;
            if current_token(&TAG_TOKEN) != Some(token) {
                return;
            }
            if pair_in_front(panel_hwnd, flyout_hwnd) {
                (seen_front, away) = (true, 0);
            } else if seen_front || started.elapsed() > FRONT_GRACE {
                away += 1;
                if away >= 2 {
                    return close_tag_window(&app, &window);
                }
            }
        }
    });
}

fn reveal_tag(app: &AppHandle, window: &WebviewWindow) {
    if let Err(error) = window.show().and_then(|()| window.set_focus()) {
        log::warn!("show tag panel: {error}");
    }
    if let Some(token) = current_token(&TAG_TOKEN) {
        watch_tag(app.clone(), window.clone(), token);
    }
    announce_tag_state(app, true);
}

fn reveal_bulk_no_activate(window: &WebviewWindow) {
    if let Ok(hwnd) = window.hwnd() {
        let _ = unsafe { ShowWindow(hwnd, SW_SHOWNOACTIVATE) };
    } else if let Err(error) = window.show() {
        log::warn!("show bulk panel: {error}");
    }
}

fn build_companion_window(
    app: &AppHandle,
    label: &str,
    title_key: &str,
    size: (f64, f64),
    focused: bool,
    always_on_top: bool,
) -> AppResult<WebviewWindow> {
    let window = WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .title(crate::i18n::t(title_key))
        .inner_size(size.0, size.1)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .skip_taskbar(true)
        .always_on_top(always_on_top)
        .visible(false)
        .focused(focused)
        .additional_browser_args(crate::webview_memory::BROWSER_ARGS)
        .build()?;
    crate::webview_memory::watch_process_failure(&window);
    crate::tray::apply_window_icon(app, &window);
    crate::webview_memory::attach(&window, true);
    Ok(window)
}

#[tauri::command]
pub async fn tag_panel_toggle(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    open: Option<bool>,
) -> AppResult<bool> {
    let existing = app.get_webview_window(LABEL);
    let open = open.unwrap_or(existing.is_none());
    if !open {
        close_tag_only(&app);
        return Ok(false);
    }
    close_bulk_if_open(&app, true);
    if let Some(window) = existing {
        if window.is_visible().unwrap_or(false) {
            let _ = window.set_focus();
        }
        return Ok(true);
    }
    let flyout = app
        .get_webview_window(crate::flyout::LABEL)
        .ok_or_else(|| AppError::Other("clipboard flyout is unavailable".into()))?;
    let font: u32 =
        settings::get_or(&*state.pool.get()?, settings::FONT_SIZE, settings::DEFAULT_FONT_SIZE)?;
    let zoom = f64::from(font) / f64::from(settings::DEFAULT_FONT_SIZE);
    let size = (TAG_INITIAL.0 * zoom, TAG_INITIAL.1 * zoom);
    let window = build_companion_window(&app, LABEL, "title.tagPanel", size, true, true)?;
    let token = NEXT.fetch_add(1, Ordering::Relaxed);
    *TAG_TOKEN.lock().unwrap_or_else(|e| e.into_inner()) = Some(token);
    reset_placement(&TAG_PLACEMENT);
    if let Ok(scale) = flyout.scale_factor() {
        let want = (
            (size.0.clamp(TAG_MIN.0, TAG_MAX.0) * scale).round() as i32,
            (size.1.clamp(TAG_MIN.1, TAG_MAX.1) * scale).round() as i32,
        );
        if let Ok((target, side)) = compute_target(&flyout, None, want, &TAG_PLACEMENT) {
            let _ = apply_size_and_position(&window, target, side, &TAG_PLACEMENT);
        }
    }
    let (handle, watched) = (app.clone(), window.clone());
    window.on_window_event(move |event| match event {
        WindowEvent::Destroyed => {
            forget(&TAG_TOKEN, token);
            reset_placement(&TAG_PLACEMENT);
            announce_tag_state(&handle, false);
        }
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            close_tag_window(&handle, &watched);
        }
        _ => {}
    });
    let (handle, fallback) = (app.clone(), window.clone());
    tauri::async_runtime::spawn(async move {
        pause(Duration::from_millis(2500)).await;
        if current_token(&TAG_TOKEN) == Some(token) && !fallback.is_visible().unwrap_or(true) {
            reveal_tag(&handle, &fallback);
        }
    });
    Ok(true)
}

#[tauri::command]
pub async fn tag_panel_fit(
    app: AppHandle,
    window: WebviewWindow,
    width: f64,
    height: f64,
) -> AppResult<()> {
    if window.label() != LABEL {
        return Ok(());
    }
    if !(width.is_finite() && height.is_finite()) {
        return Err(AppError::Other("invalid tag panel size".into()));
    }
    let flyout = app
        .get_webview_window(crate::flyout::LABEL)
        .ok_or_else(|| AppError::Other("clipboard flyout is unavailable".into()))?;
    let scale = flyout.scale_factor()?;
    let want = (
        (width.clamp(TAG_MIN.0, TAG_MAX.0) * scale).round() as i32,
        (height.clamp(TAG_MIN.1, TAG_MAX.1) * scale).round() as i32,
    );
    let (target, side) = compute_target(&flyout, None, want, &TAG_PLACEMENT)?;
    apply_size_and_position(&window, target, side, &TAG_PLACEMENT)?;
    if !window.is_visible()? {
        reveal_tag(&app, &window);
    }
    Ok(())
}

#[tauri::command]
pub async fn tag_panel_close(app: AppHandle) -> AppResult<()> {
    close_tag_only(&app);
    Ok(())
}

#[tauri::command]
pub fn tag_panel_get_filter() -> TagFilter {
    FILTER.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

#[tauri::command]
pub fn tag_panel_set_filter(app: AppHandle, filter: TagFilter) -> TagFilter {
    let mut normalized = filter;
    if normalized.untagged_only {
        normalized.tag_ids.clear();
    } else {
        normalized.tag_ids.sort_unstable();
        normalized.tag_ids.dedup();
    }
    *FILTER.lock().unwrap_or_else(|e| e.into_inner()) = normalized.clone();
    let _ = app.emit("tagpanel://filter", &normalized);
    normalized
}

#[tauri::command]
pub async fn bulk_panel_sync(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    bulk: BulkState,
) -> AppResult<bool> {
    *BULK_STATE.lock().unwrap_or_else(|e| e.into_inner()) = bulk.clone();
    let _ = app.emit("bulkpanel://state", &bulk);
    if !bulk.active {
        close_bulk_if_open(&app, false);
        return Ok(false);
    }
    close_tag_only(&app);
    if let Some(existing) = app.get_webview_window(BULK_LABEL) {
        if !existing.is_visible().unwrap_or(false) {
            reveal_bulk_no_activate(&existing);
        }
        return Ok(true);
    }
    let flyout = app
        .get_webview_window(crate::flyout::LABEL)
        .ok_or_else(|| AppError::Other("clipboard flyout is unavailable".into()))?;
    let font: u32 =
        settings::get_or(&*state.pool.get()?, settings::FONT_SIZE, settings::DEFAULT_FONT_SIZE)?;
    let zoom = f64::from(font) / f64::from(settings::DEFAULT_FONT_SIZE);
    let size = (BULK_INITIAL.0 * zoom, BULK_INITIAL.1 * zoom);
    let window = build_companion_window(
        &app,
        BULK_LABEL,
        "title.bulkPanel",
        size,
        false,
        crate::flyout::is_pinned(),
    )?;
    let token = NEXT.fetch_add(1, Ordering::Relaxed);
    *BULK_TOKEN.lock().unwrap_or_else(|e| e.into_inner()) = Some(token);
    reset_placement(&BULK_PLACEMENT);
    if let Ok(scale) = flyout.scale_factor() {
        let want = (
            (size.0.clamp(BULK_MIN.0, BULK_MAX.0) * scale).round() as i32,
            (size.1.clamp(BULK_MIN.1, BULK_MAX.1) * scale).round() as i32,
        );
        if let Ok((target, side)) = compute_target(&flyout, None, want, &BULK_PLACEMENT) {
            let _ = apply_size_and_position(&window, target, side, &BULK_PLACEMENT);
        }
    }
    let (handle, watched) = (app.clone(), window.clone());
    window.on_window_event(move |event| match event {
        WindowEvent::Destroyed => {
            forget(&BULK_TOKEN, token);
            reset_placement(&BULK_PLACEMENT);
        }
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            close_bulk_window(&handle, &watched, true);
        }
        _ => {}
    });
    let fallback = window.clone();
    tauri::async_runtime::spawn(async move {
        pause(Duration::from_millis(1800)).await;
        if current_token(&BULK_TOKEN) == Some(token) && !fallback.is_visible().unwrap_or(true) {
            reveal_bulk_no_activate(&fallback);
        }
    });
    Ok(true)
}

#[tauri::command]
pub fn bulk_panel_get_state() -> BulkState {
    BULK_STATE.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

#[tauri::command]
pub async fn bulk_panel_fit(
    app: AppHandle,
    window: WebviewWindow,
    width: f64,
    height: f64,
) -> AppResult<()> {
    if window.label() != BULK_LABEL {
        return Ok(());
    }
    if !(width.is_finite() && height.is_finite()) {
        return Err(AppError::Other("invalid bulk panel size".into()));
    }
    let flyout = app
        .get_webview_window(crate::flyout::LABEL)
        .ok_or_else(|| AppError::Other("clipboard flyout is unavailable".into()))?;
    let scale = flyout.scale_factor()?;
    let want = (
        (width.clamp(BULK_MIN.0, BULK_MAX.0) * scale).round() as i32,
        (height.clamp(BULK_MIN.1, BULK_MAX.1) * scale).round() as i32,
    );
    let (target, side) = compute_target(&flyout, None, want, &BULK_PLACEMENT)?;
    apply_size_and_position(&window, target, side, &BULK_PLACEMENT)?;
    if !window.is_visible()? {
        reveal_bulk_no_activate(&window);
    }
    Ok(())
}

#[tauri::command]
pub fn bulk_panel_action(
    app: AppHandle,
    action: String,
    tag_id: Option<i64>,
    assigned: Option<bool>,
    tag_name: Option<String>,
) -> AppResult<()> {
    let _ = app.emit(
        "bulkpanel://action",
        serde_json::json!({
            "action": action,
            "tagId": tag_id,
            "assigned": assigned,
            "tagName": tag_name,
        }),
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const AREA: Rect = Rect { x: 0, y: 0, w: 1920, h: 1040 };

    #[test]
    fn places_right_when_room_otherwise_left_and_respects_sticky_side() {
        let flyout_left = Rect { x: 100, y: 120, w: 396, h: 616 };
        let (r, side_r) = place_with_side(flyout_left, (284, 440), AREA, 8, None, 24);
        assert_eq!(r, Rect { x: 504, y: 120, w: 284, h: 440 });
        assert_eq!(side_r, Side::Right);

        let flyout_right = Rect { x: 1500, y: 120, w: 396, h: 616 };
        let (l, side_l) = place_with_side(flyout_right, (284, 440), AREA, 8, None, 24);
        assert_eq!(l, Rect { x: 1208, y: 120, w: 284, h: 440 });
        assert_eq!(side_l, Side::Left);

        // Once flipped to the left, dragging slightly leftward keeps it on the left instead of flickering.
        let flyout_mid = Rect { x: 1100, y: 120, w: 396, h: 616 };
        let (kept_l, side_kept) = place_with_side(flyout_mid, (284, 440), AREA, 8, Some(Side::Left), 24);
        assert_eq!(kept_l, Rect { x: 808, y: 120, w: 284, h: 440 });
        assert_eq!(side_kept, Side::Left);
    }

    #[test]
    fn companion_windows_are_granted_default_capabilities() {
        let cap: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json"))
                .expect("valid default capability JSON");
        let windows: Vec<&str> = cap["windows"]
            .as_array()
            .expect("windows array")
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        for required in [
            "flyout",
            LABEL,
            BULK_LABEL,
            "library",
            "settings",
            "welcome",
            "note-*",
            "notepanel-*",
        ] {
            assert!(
                windows.contains(&required),
                "capabilities/default.json is missing window '{required}'"
            );
        }
    }
}
