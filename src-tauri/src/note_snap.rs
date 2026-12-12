//! Magnetic edges for ordinary note windows. Work in physical screen pixels and
//! edit Windows' proposed drag rectangle, so saving/restoring geometry never snaps.

use std::cell::RefCell;
use std::collections::BTreeSet;
use std::sync::atomic::{AtomicBool, Ordering};

use tauri::WebviewWindow;
use windows::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM},
    Graphics::{
        Dwm::{DWMWA_CLOAKED, DwmGetWindowAttribute},
        Gdi::{GetMonitorInfoW, MONITOR_DEFAULTTONEAREST, MONITORINFO, MonitorFromRect},
    },
    UI::{
        HiDpi::GetDpiForWindow,
        Input::KeyboardAndMouse::{GetAsyncKeyState, VK_MENU},
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{
            GetWindowRect, IsIconic, IsWindowVisible, IsZoomed, SWP_NOACTIVATE, SWP_NOZORDER,
            SetWindowPos, WM_MOVING, WM_NCDESTROY, WM_SIZING,
        },
    },
};

use crate::error::{AppError, AppResult};

pub(crate) const MIN_W: f64 = 200.0;
pub(crate) const MIN_H: f64 = 160.0;
const SNAP_DISTANCE: f64 = 12.0;
const SUBCLASS_ID: usize = 1;

/// Settings > Notes: people who keep notes close together can turn the magnet off.
/// Read on every drag message, so a change applies to the next move without reopening notes.
static ENABLED: AtomicBool = AtomicBool::new(true);

pub(crate) fn set_enabled(enabled: bool) {
    ENABLED.store(enabled, Ordering::Relaxed);
}

thread_local! {
    // Only the owning UI thread touches this registry. Never hold a borrow across
    // native calls, which can synchronously dispatch another window message.
    static WINDOWS: RefCell<BTreeSet<isize>> = const { RefCell::new(BTreeSet::new()) };
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Rect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

impl Rect {
    fn width(self) -> i32 {
        self.right - self.left
    }
    fn height(self) -> i32 {
        self.bottom - self.top
    }
    fn translated(self, x: i32, y: i32) -> Self {
        Self {
            left: self.left + x,
            right: self.right + x,
            top: self.top + y,
            bottom: self.bottom + y,
        }
    }
    fn overlaps(self, other: Self) -> bool {
        overlap(self.left, self.right, other.left, other.right) > 0
            && overlap(self.top, self.bottom, other.top, other.bottom) > 0
    }
    fn contains(self, other: Self) -> bool {
        other.left >= self.left
            && other.top >= self.top
            && other.right <= self.right
            && other.bottom <= self.bottom
    }
}

impl From<RECT> for Rect {
    fn from(r: RECT) -> Self {
        Self {
            left: r.left,
            top: r.top,
            right: r.right,
            bottom: r.bottom,
        }
    }
}
impl From<Rect> for RECT {
    fn from(r: Rect) -> Self {
        Self {
            left: r.left,
            top: r.top,
            right: r.right,
            bottom: r.bottom,
        }
    }
}

fn overlap(a: i32, b: i32, c: i32, d: i32) -> i32 {
    b.min(d) - a.max(c)
}

fn nearest_delta(deltas: impl IntoIterator<Item = i32>, distance: i32) -> Option<i32> {
    deltas
        .into_iter()
        .filter(|d| d.abs() <= distance)
        .min_by_key(|d| d.abs())
}

#[derive(Clone, Copy, Debug)]
enum Side {
    Left,
    Right,
    Above,
    Below,
}

/// A positive shared edge is required: corners and distant collinear windows
/// should not attract one another. Stable iteration breaks equal-distance ties.
fn contacts(rect: Rect, peer: Rect, distance: i32) -> Vec<(Side, i32, i32)> {
    let mut found = Vec::with_capacity(4);
    let y = overlap(rect.top, rect.bottom, peer.top, peer.bottom);
    let x = overlap(rect.left, rect.right, peer.left, peer.right);
    for (side, delta, shared) in [
        (Side::Left, peer.left - rect.right, y),
        (Side::Right, peer.right - rect.left, y),
        (Side::Above, peer.top - rect.bottom, x),
        (Side::Below, peer.bottom - rect.top, x),
    ] {
        if shared > 0 && delta.abs() <= distance {
            found.push((side, delta, shared));
        }
    }
    found
}

fn snap_move(rect: Rect, peers: &[Rect], distance: i32) -> Rect {
    let mut best: Option<((i32, i32), Rect)> = None;
    for &peer in peers {
        for (side, delta, _) in contacts(rect, peer, distance) {
            let (candidate, align) = match side {
                Side::Left | Side::Right => {
                    let align =
                        nearest_delta([peer.top - rect.top, peer.bottom - rect.bottom], distance)
                            .unwrap_or(0);
                    (rect.translated(delta, align), align)
                }
                Side::Above | Side::Below => {
                    let align =
                        nearest_delta([peer.left - rect.left, peer.right - rect.right], distance)
                            .unwrap_or(0);
                    (rect.translated(align, delta), align)
                }
            };
            let score = (delta.abs(), align.abs());
            if !peers.iter().any(|p| candidate.overlaps(*p))
                && best.as_ref().is_none_or(|(old, _)| score < *old)
            {
                best = Some((score, candidate));
            }
        }
    }
    best.map_or(rect, |(_, candidate)| candidate)
}

/// Only the grabbed edge(s) move. In particular, resizing the bottom of a note
/// beside another note aligns their bottoms without moving either title bar.
fn snap_resize(rect: Rect, peers: &[Rect], edge: usize, distance: i32, min: (i32, i32)) -> Rect {
    let mut result = rect;
    let left = matches!(edge, 1 | 4 | 7);
    let right = matches!(edge, 2 | 5 | 8);
    let top = matches!(edge, 3..=5);
    let bottom = matches!(edge, 6..=8);
    if left || right {
        let position = if left { rect.left } else { rect.right };
        let candidates = peers
            .iter()
            .filter(|p| overlap(rect.top, rect.bottom, p.top, p.bottom) >= -distance)
            .flat_map(|p| [p.left, p.right])
            .filter(|&p| {
                if left {
                    rect.right - p >= min.0
                } else {
                    p - rect.left >= min.0
                }
            })
            .map(|p| p - position);
        if let Some(delta) = nearest_delta(candidates, distance) {
            if left {
                result.left += delta;
            } else {
                result.right += delta;
            }
        }
    }
    if top || bottom {
        let position = if top { rect.top } else { rect.bottom };
        let candidates = peers
            .iter()
            .filter(|p| overlap(result.left, result.right, p.left, p.right) >= -distance)
            .flat_map(|p| [p.top, p.bottom])
            .filter(|&p| {
                if top {
                    rect.bottom - p >= min.1
                } else {
                    p - rect.top >= min.1
                }
            })
            .map(|p| p - position);
        if let Some(delta) = nearest_delta(candidates, distance) {
            if top {
                result.top += delta;
            } else {
                result.bottom += delta;
            }
        }
    }
    // Do not introduce a new overlap with a third note when attracting an edge.
    if peers
        .iter()
        .any(|p| result.overlaps(*p) && !rect.overlaps(*p))
    {
        rect
    } else {
        result
    }
}

fn matched_rect(peer: Rect, side: Side) -> Rect {
    match side {
        Side::Left => peer.translated(-peer.width(), 0),
        Side::Right => peer.translated(peer.width(), 0),
        Side::Above => peer.translated(0, -peer.height()),
        Side::Below => peer.translated(0, peer.height()),
    }
}

fn match_size(
    rect: Rect,
    peers: &[Rect],
    tolerance: i32,
    min: (i32, i32),
    area: Rect,
) -> Result<Rect, MatchResult> {
    let mut candidates: Vec<_> = peers
        .iter()
        .flat_map(|&peer| {
            contacts(rect, peer, tolerance)
                .into_iter()
                .map(move |(side, gap, shared)| ((gap.abs(), -shared), matched_rect(peer, side)))
        })
        .collect();
    candidates.sort_by_key(|(score, _)| *score);
    if candidates.is_empty() {
        return Err(MatchResult::NoNeighbor);
    }
    candidates
        .into_iter()
        .map(|(_, r)| r)
        .find(|r| {
            r.width() >= min.0
                && r.height() >= min.1
                && area.contains(*r)
                && !peers.iter().any(|p| r.overlaps(*p))
        })
        .ok_or(MatchResult::NoRoom)
}

fn metrics(hwnd: HWND) -> (i32, (i32, i32)) {
    let scale = unsafe { GetDpiForWindow(hwnd) }.max(96) as f64 / 96.0;
    (
        (SNAP_DISTANCE * scale).round() as i32,
        ((MIN_W * scale).ceil() as i32, (MIN_H * scale).ceil() as i32),
    )
}

fn window_rect(hwnd: HWND) -> Option<Rect> {
    let mut rect = RECT::default();
    unsafe { GetWindowRect(hwnd, &mut rect) }.ok()?;
    Some(rect.into())
}

fn eligible(hwnd: HWND) -> bool {
    let mut cloaked: u32 = 0;
    unsafe {
        if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() || IsZoomed(hwnd).as_bool()
        {
            return false;
        }
        let _ = DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            &mut cloaked as *mut _ as *mut _,
            size_of::<u32>() as u32,
        );
    }
    cloaked == 0
}

fn peers(hwnd: HWND) -> Vec<Rect> {
    let handles: Vec<_> = WINDOWS.with(|windows| windows.borrow().iter().copied().collect());
    handles
        .into_iter()
        .filter(|&h| h != hwnd.0 as isize)
        .map(|h| HWND(h as *mut _))
        .filter(|&h| eligible(h))
        .filter_map(window_rect)
        .collect()
}

/// Called from stickies' preparation closure, on the window's owning UI thread.
pub(crate) fn install(window: &WebviewWindow) -> AppResult<()> {
    install_hwnd(window.hwnd()?)
}

fn install_hwnd(hwnd: HWND) -> AppResult<()> {
    if !unsafe { SetWindowSubclass(hwnd, Some(subclass), SUBCLASS_ID, 0) }.as_bool() {
        return Err(AppError::Other("could not install note snapping".into()));
    }
    WINDOWS.with(|windows| windows.borrow_mut().insert(hwnd.0 as isize));
    Ok(())
}

unsafe extern "system" fn subclass(
    hwnd: HWND,
    msg: u32,
    wp: WPARAM,
    lp: LPARAM,
    id: usize,
    _: usize,
) -> LRESULT {
    if msg == WM_NCDESTROY {
        WINDOWS.with(|windows| windows.borrow_mut().remove(&(hwnd.0 as isize)));
        let _ = unsafe { RemoveWindowSubclass(hwnd, Some(subclass), id) };
    }
    let result = unsafe { DefSubclassProc(hwnd, msg, wp, lp) };
    if matches!(msg, WM_MOVING | WM_SIZING)
        && lp.0 != 0
        && ENABLED.load(Ordering::Relaxed)
        && unsafe { GetAsyncKeyState(VK_MENU.0 as i32) } >= 0
    {
        // WM_MOVING/WM_SIZING guarantee a writable RECT for this callback only.
        let proposed = unsafe { &mut *(lp.0 as *mut RECT) };
        let rect = Rect::from(*proposed);
        let (distance, min) = metrics(hwnd);
        let peers = peers(hwnd);
        *proposed = if msg == WM_MOVING {
            snap_move(rect, &peers, distance)
        } else {
            snap_resize(rect, &peers, wp.0, distance, min)
        }
        .into();
        return LRESULT(1);
    }
    result
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum MatchResult {
    Matched,
    NoNeighbor,
    NoRoom,
}

/// Affect only one note: the invoking window, or the note whose settings panel asks
/// (`id`). The normal move/resize events persist geometry.
#[tauri::command]
pub async fn note_match_neighbor_size(window: WebviewWindow, id: Option<i64>) -> AppResult<MatchResult> {
    use tauri::Manager;
    let window = match id {
        Some(id) => window.app_handle().get_webview_window(&crate::stickies::label(id))
            .ok_or_else(|| AppError::Other("note window unavailable".into()))?,
        None => window,
    };
    if !window.label().starts_with("note-") {
        return Err(AppError::Other("not a note window".into()));
    }
    crate::lifecycle::ensure_available()?;
    let (tx, mut rx) = tauri::async_runtime::channel(1);
    let owner = window.clone();
    window.run_on_main_thread(move || {
        let result = (|| {
            crate::lifecycle::ensure_available()?;
            let hwnd = owner.hwnd()?;
            if !eligible(hwnd) {
                return Ok(MatchResult::NoNeighbor);
            }
            let rect = window_rect(hwnd)
                .ok_or_else(|| AppError::Other("note window unavailable".into()))?;
            let (_, min) = metrics(hwnd);
            let monitor = unsafe { MonitorFromRect(&RECT::from(rect), MONITOR_DEFAULTTONEAREST) };
            let mut info = MONITORINFO {
                cbSize: size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            if !unsafe { GetMonitorInfoW(monitor, &mut info) }.as_bool() {
                return Ok(MatchResult::NoRoom);
            }
            // Two physical pixels tolerate DPI rounding, but do not match a merely nearby note.
            let matched = match match_size(rect, &peers(hwnd), 2, min, info.rcWork.into()) {
                Ok(rect) => rect,
                Err(outcome) => return Ok(outcome),
            };
            unsafe {
                SetWindowPos(
                    hwnd,
                    None,
                    matched.left,
                    matched.top,
                    matched.width(),
                    matched.height(),
                    SWP_NOACTIVATE | SWP_NOZORDER,
                )
            }
            .map_err(|e| AppError::Other(format!("match note size: {e}")))?;
            Ok(MatchResult::Matched)
        })();
        let _ = tx.try_send(result);
    })?;
    rx.recv()
        .await
        .ok_or_else(|| AppError::Other("note size update was interrupted".into()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn r(x: i32, y: i32, w: i32, h: i32) -> Rect {
        Rect {
            left: x,
            top: y,
            right: x + w,
            bottom: y + h,
        }
    }
    const MIN: (i32, i32) = (200, 160);

    #[test]
    fn native_subclass_handles_drag_messages_and_cleans_up_without_snapping_programmatic_moves() {
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, SW_HIDE, SendMessageW, ShowWindow, WS_EX_NOACTIVATE,
            WS_EX_TOOLWINDOW, WS_POPUP, WS_VISIBLE,
        };
        use windows::core::w;

        // Off-screen, non-activating test windows. No mouse/keyboard input, app
        // profile, clipboard, or user-owned HWND is touched by this test.
        struct TestWindow(HWND);
        impl TestWindow {
            fn new(x: i32) -> Self {
                let hwnd = unsafe {
                    CreateWindowExW(
                        WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
                        w!("STATIC"),
                        w!("PebbleNote snap test"),
                        WS_POPUP | WS_VISIBLE,
                        x,
                        -30000,
                        400,
                        360,
                        None,
                        None,
                        None,
                        None,
                    )
                }
                .unwrap();
                install_hwnd(hwnd).unwrap();
                Self(hwnd)
            }
        }
        impl Drop for TestWindow {
            fn drop(&mut self) {
                let _ = unsafe { DestroyWindow(self.0) };
            }
        }
        fn send(hwnd: HWND, message: u32, edge: usize, rect: Rect) -> Rect {
            let mut native = RECT::from(rect);
            unsafe {
                SendMessageW(
                    hwnd,
                    message,
                    Some(WPARAM(edge)),
                    Some(LPARAM(&mut native as *mut _ as isize)),
                )
            };
            native.into()
        }

        let current = TestWindow::new(-29000);
        let peer = TestWindow::new(-30000);
        let target = window_rect(peer.0).unwrap();
        let original = window_rect(current.0).unwrap();
        assert_eq!(peers(current.0), vec![target]);
        let proposed = target.translated(target.width() + 5, 0);
        // Respect the user's real Alt state even when the message is synthetic.
        let bypass = unsafe { GetAsyncKeyState(VK_MENU.0 as i32) } < 0;
        assert_eq!(
            send(current.0, WM_MOVING, 0, proposed),
            if bypass {
                proposed
            } else {
                target.translated(target.width(), 0)
            }
        );
        let resize = Rect {
            bottom: target.bottom - 5,
            ..target.translated(target.width(), 0)
        };
        assert_eq!(
            send(current.0, WM_SIZING, 6, resize),
            if bypass {
                resize
            } else {
                target.translated(target.width(), 0)
            }
        );
        assert_eq!(
            window_rect(current.0),
            Some(original),
            "drag messages only edit the proposal"
        );
        // No other test sends native drag messages, so this global switch cannot race.
        set_enabled(false);
        assert_eq!(send(current.0, WM_MOVING, 0, proposed), proposed, "the magnet setting turns move snapping off");
        assert_eq!(send(current.0, WM_SIZING, 6, resize), resize, "the magnet setting turns resize snapping off");
        set_enabled(true);
        unsafe {
            SetWindowPos(
                current.0,
                None,
                proposed.left,
                proposed.top,
                proposed.width(),
                proposed.height(),
                SWP_NOACTIVATE | SWP_NOZORDER,
            )
        }
        .unwrap();
        assert_eq!(
            window_rect(current.0),
            Some(proposed),
            "restored/programmatic geometry must not snap"
        );
        let _ = unsafe { ShowWindow(peer.0, SW_HIDE) };
        assert!(
            peers(current.0).is_empty(),
            "hidden notes cannot attract a drag"
        );
        let peer_handle = peer.0.0 as isize;
        drop(peer);
        assert!(!WINDOWS.with(|windows| windows.borrow().contains(&peer_handle)));
        let current_handle = current.0.0 as isize;
        drop(current);
        assert!(!WINDOWS.with(|windows| windows.borrow().contains(&current_handle)));
    }

    #[test]
    fn moving_attaches_all_four_sides_and_aligns_nearby_ends() {
        let peer = r(500, 500, 260, 240);
        for (input, expected) in [
            (r(235, 506, 260, 240), r(240, 500, 260, 240)),
            (r(767, 492, 260, 240), r(760, 500, 260, 240)),
            (r(506, 251, 260, 240), r(500, 260, 260, 240)),
            (r(495, 748, 260, 240), r(500, 740, 260, 240)),
        ] {
            assert_eq!(snap_move(input, &[peer], 12), expected);
        }
    }

    #[test]
    fn moving_detaches_beyond_threshold_and_ignores_corners_or_distant_alignment() {
        let peer = r(500, 500, 260, 240);
        for input in [
            r(773, 500, 260, 240),
            r(767, 745, 260, 240),
            r(767, -500, 260, 240),
            r(510, 510, 260, 240),
        ] {
            assert_eq!(snap_move(input, &[peer], 12), input);
        }
    }

    #[test]
    fn snapping_supports_negative_monitor_coordinates_and_scaled_thresholds() {
        let peer = r(-1000, -400, 520, 480);
        let input = r(-460, -390, 520, 480);
        assert_eq!(snap_move(input, &[peer], 24), r(-480, -400, 520, 480));
        assert_eq!(snap_move(input, &[peer], 12), input);
    }

    #[test]
    fn moving_chooses_closest_edge_without_overlapping_a_third_note() {
        let input = r(506, 500, 260, 240);
        assert_eq!(
            snap_move(input, &[r(240, 500, 260, 240), r(770, 500, 260, 240)], 12),
            r(510, 500, 260, 240)
        );
        assert_eq!(
            snap_move(input, &[r(240, 500, 260, 240), r(500, 400, 260, 160)], 12),
            input
        );
    }

    #[test]
    fn resizing_aligns_height_or_width_without_moving_the_opposite_edge() {
        assert_eq!(
            snap_resize(r(760, 500, 260, 233), &[r(500, 500, 260, 300)], 6, 12, MIN),
            r(760, 500, 260, 233)
        );
        assert_eq!(
            snap_resize(r(760, 500, 260, 293), &[r(500, 500, 260, 300)], 6, 12, MIN),
            r(760, 500, 260, 300)
        );
        assert_eq!(
            snap_resize(r(500, 800, 253, 240), &[r(500, 500, 260, 300)], 2, 12, MIN),
            r(500, 800, 260, 240)
        );
        assert_eq!(
            snap_resize(r(507, 800, 253, 240), &[r(500, 500, 260, 300)], 1, 12, MIN),
            r(500, 800, 260, 240)
        );
        assert_eq!(
            snap_resize(r(760, 506, 260, 294), &[r(500, 500, 260, 300)], 3, 12, MIN),
            r(760, 500, 260, 300)
        );
    }

    #[test]
    fn resize_corners_and_minimum_dimensions_are_respected() {
        assert_eq!(
            snap_resize(r(500, 800, 253, 240), &[r(500, 500, 260, 300)], 8, 12, MIN),
            r(500, 800, 260, 240)
        );
        let input = r(760, 500, 260, 166);
        assert_eq!(
            snap_resize(input, &[r(500, 500, 260, 155)], 6, 12, MIN),
            input
        );
        let input = r(500, 800, 206, 240);
        assert_eq!(
            snap_resize(input, &[r(500, 500, 195, 300)], 2, 12, MIN),
            input
        );
    }

    #[test]
    fn matching_copies_both_dimensions_and_keeps_the_attached_side() {
        let peer = r(600, 500, 300, 280);
        let area = r(0, 0, 1920, 1080);
        for (input, expected) in [
            (r(340, 510, 260, 240), r(300, 500, 300, 280)),
            (r(900, 510, 260, 240), r(900, 500, 300, 280)),
            (r(610, 260, 260, 240), r(600, 220, 300, 280)),
            (r(610, 780, 260, 240), r(600, 780, 300, 280)),
        ] {
            assert_eq!(match_size(input, &[peer], 2, MIN, area), Ok(expected));
        }
    }

    #[test]
    fn matching_requires_contact_room_and_compatible_minimum_size() {
        let area = r(0, 0, 1920, 1080);
        let peer = r(600, 500, 300, 280);
        assert_eq!(
            match_size(r(904, 500, 260, 240), &[peer], 2, MIN, area),
            Err(MatchResult::NoNeighbor)
        );
        assert_eq!(
            match_size(r(900, 780, 260, 240), &[peer], 2, MIN, area),
            Err(MatchResult::NoNeighbor)
        );
        assert_eq!(
            match_size(r(900, 500, 260, 240), &[peer], 2, (400, 320), area),
            Err(MatchResult::NoRoom)
        );
        assert_eq!(
            match_size(r(600, 780, 260, 240), &[peer], 2, MIN, r(0, 0, 1920, 1040)),
            Err(MatchResult::NoRoom)
        );
        assert_eq!(
            match_size(
                r(900, 500, 260, 240),
                &[peer, r(1160, 500, 260, 240)],
                2,
                MIN,
                area
            ),
            Ok(r(900, 500, 260, 240))
        );
    }
}
