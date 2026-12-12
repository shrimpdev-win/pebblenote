//! The "이 메모 설정" panel: a small popup window beside a note, so the note's own text
//! stays visible while its look and placement are changed.
//!
//! The page inside (`src/note/NotePanel.tsx`) works on the note through the ordinary
//! note commands and `note://changed`. This module only owns the window: where it goes,
//! when it appears, and when it closes.

use std::collections::BTreeMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::WindowsAndMessaging::{GA_ROOTOWNER, GetAncestor, GetForegroundWindow};

use crate::db::settings;
use crate::error::{AppError, AppResult};
use crate::state::AppState;

const PREFIX: &str = "notepanel-";
/// Space between the note and the panel, and the margin kept to the screen edge (logical px).
const GAP: f64 = 8.0;
/// Size until the page has measured itself (logical px at the 13px text size).
const INITIAL: (f64, f64) = (332.0, 590.0);
const MIN: (f64, f64) = (240.0, 160.0);
const MAX: (f64, f64) = (640.0, 1600.0);
/// Focus can leave for a moment (a colour chooser, the page taking keyboard focus), and
/// focus notifications from a WebView can be late or missing. So the panel is closed by
/// looking at the real foreground window: once right after a blur, and on this interval.
const WATCH_EVERY: Duration = Duration::from_millis(120);
/// A panel that never came to the front is still closed after this long.
const FRONT_GRACE: Duration = Duration::from_millis(1500);

/// Open panels by label. The number tells a reopened panel from the one it replaced.
static OPEN: Mutex<BTreeMap<String, u64>> = Mutex::new(BTreeMap::new());
static NEXT: AtomicU64 = AtomicU64::new(1);

pub(crate) fn label(id: i64) -> String {
    format!("{PREFIX}{id}")
}

fn note_id(label: &str) -> Option<i64> {
    label.strip_prefix(PREFIX)?.parse().ok()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Rect {
    x: i32,
    y: i32,
    w: i32,
    h: i32,
}

/// Right of the note when that fits, otherwise left, otherwise against the roomier
/// screen edge (over the note). The result is always inside the work area; a panel
/// taller or wider than the area is shortened and the page scrolls.
fn place(note: Rect, want: (i32, i32), area: Rect, gap: i32) -> Rect {
    let w = want.0.min(area.w - 2 * gap).max(1);
    let h = want.1.min(area.h - 2 * gap).max(1);
    let (area_right, note_right) = (area.x + area.w, note.x + note.w);
    let x = if note_right + gap + w <= area_right - gap {
        note_right + gap
    } else if note.x - gap - w >= area.x + gap {
        note.x - gap - w
    } else if area_right - note_right >= note.x - area.x {
        area_right - gap - w
    } else {
        area.x + gap
    };
    let top = area.y + gap;
    let y = note.y.clamp(top, (area.y + area.h - gap - h).max(top));
    Rect { x, y, w, h }
}

fn open_token(label: &str) -> Option<u64> {
    OPEN.lock().unwrap_or_else(|e| e.into_inner()).get(label).copied()
}

fn forget(label: &str, token: u64) {
    let mut open = OPEN.lock().unwrap_or_else(|e| e.into_inner());
    if open.get(label) == Some(&token) {
        open.remove(label);
    }
}

fn close(window: &WebviewWindow) {
    OPEN.lock().unwrap_or_else(|e| e.into_inner()).remove(window.label());
    if let Err(error) = window.destroy() {
        log::warn!("close note panel {}: {error}", window.label());
    }
}

/// "Hide all notes" leaves the note windows alive but out of sight; a panel must not stay behind.
pub(crate) fn close_all(app: &AppHandle) {
    for (name, window) in app.webview_windows() {
        if name.starts_with(PREFIX) {
            close(&window);
        }
    }
}

/// The note was hidden, deleted or destroyed: its panel has nothing left to edit.
pub(crate) fn close_for(app: &AppHandle, id: i64) {
    if let Some(window) = app.get_webview_window(&label(id)) {
        close(&window);
    }
}

/// The window a file dialog for this note should belong to. While the panel is showing it owns
/// the dialog, so the dialog counts as "the panel is in front" and the panel is still there
/// (with the result) when the dialog closes. Otherwise the note window owns it, as before.
pub(crate) fn dialog_parent(app: &AppHandle, id: i64) -> Option<WebviewWindow> {
    app.get_webview_window(&label(id))
        .filter(|panel| panel.is_visible().unwrap_or(false))
        .or_else(|| app.get_webview_window(&crate::stickies::label(id)))
}

/// True while the panel, or a popup it owns (colour chooser, dialog), is in front.
fn in_front(panel: isize) -> bool {
    let panel = HWND(panel as *mut _);
    let foreground = unsafe { GetForegroundWindow() };
    !foreground.is_invalid() && (foreground == panel || unsafe { GetAncestor(foreground, GA_ROOTOWNER) } == panel)
}

/// Closes the panel once something else has stayed in front for two looks in a row.
fn watch(window: WebviewWindow, token: u64) {
    let Ok(hwnd) = window.hwnd().map(|hwnd| hwnd.0 as isize) else { return };
    tauri::async_runtime::spawn(async move {
        let (started, mut seen_front, mut away) = (Instant::now(), false, 0);
        loop {
            pause(WATCH_EVERY).await;
            if open_token(window.label()) != Some(token) {
                return;
            }
            if in_front(hwnd) {
                (seen_front, away) = (true, 0);
            } else if seen_front || started.elapsed() > FRONT_GRACE {
                away += 1;
                if away >= 2 {
                    return close(&window);
                }
            }
        }
    });
}

fn announce(app: &AppHandle, id: i64, open: bool) {
    let _ = app.emit("notepanel://state", serde_json::json!({ "id": id, "open": open }));
}

fn geometry(note: &WebviewWindow, size: (f64, f64)) -> AppResult<Rect> {
    let scale = note.scale_factor()?;
    let monitor = note.current_monitor()?.or(note.primary_monitor()?)
        .ok_or_else(|| AppError::Other("no monitor for the note panel".into()))?;
    let area = monitor.work_area();
    let (position, outer) = (note.outer_position()?, note.outer_size()?);
    let px = |logical: f64| (logical * scale).round() as i32;
    Ok(place(
        Rect { x: position.x, y: position.y, w: outer.width as i32, h: outer.height as i32 },
        (px(size.0.clamp(MIN.0, MAX.0)), px(size.1.clamp(MIN.1, MAX.1))),
        Rect { x: area.position.x, y: area.position.y, w: area.size.width as i32, h: area.size.height as i32 },
        px(GAP),
    ))
}

/// `target` is where the visible panel goes. An undecorated window with a shadow still
/// has an invisible frame around its content, so the window itself starts a little
/// further out; without this the gap to the note would be wider than intended.
fn apply_geometry(window: &WebviewWindow, target: Rect) -> AppResult<()> {
    window.set_size(PhysicalSize::new(target.w.max(1) as u32, target.h.max(1) as u32))?;
    let (outer, inner) = (window.outer_position()?, window.inner_position()?);
    window.set_position(PhysicalPosition::new(target.x - (inner.x - outer.x), target.y - (inner.y - outer.y)))?;
    Ok(())
}

/// The note's settings button. `open` says what the press means: pressing the button
/// while the panel is open first takes the focus away, which closes the panel, so the
/// note decides at press time and sends `false`. Without `open` it toggles.
/// Returns whether the panel is open afterwards.
#[tauri::command]
pub async fn note_panel_toggle(app: AppHandle, state: tauri::State<'_, AppState>, id: i64, open: Option<bool>) -> AppResult<bool> {
    let mine = label(id);
    let existing = app.get_webview_window(&mine);
    let open = open.unwrap_or(existing.is_none());
    if !open {
        close_all(&app);
        return Ok(false);
    }
    // Only one note's panel at a time.
    for (name, window) in app.webview_windows() {
        if name.starts_with(PREFIX) && name != mine {
            close(&window);
        }
    }
    if let Some(window) = existing {
        if window.is_visible().unwrap_or(false) {
            let _ = window.set_focus();
        }
        return Ok(true);
    }
    let note = app.get_webview_window(&crate::stickies::label(id))
        .ok_or_else(|| AppError::Other(crate::i18n::t("err.noteNotFound")))?;
    let font: u32 = settings::get_or(&*state.pool.get()?, settings::FONT_SIZE, settings::DEFAULT_FONT_SIZE)?;
    let zoom = f64::from(font) / f64::from(settings::DEFAULT_FONT_SIZE);
    let size = (INITIAL.0 * zoom, INITIAL.1 * zoom);
    let window = WebviewWindowBuilder::new(&app, &mine, WebviewUrl::App("index.html".into()))
        .title(crate::i18n::t("title.notePanel"))
        .inner_size(size.0, size.1)
        .decorations(false)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .skip_taskbar(true)
        // Above an "always on top" note too. It never lingers: it closes when focus leaves.
        .always_on_top(true)
        // Stays hidden until the page has measured itself (`note_panel_fit`).
        .visible(false)
        .focused(true)
        .additional_browser_args(crate::webview_memory::BROWSER_ARGS)
        .build()?;
    crate::webview_memory::watch_process_failure(&window);
    crate::tray::apply_window_icon(&app, &window);
    crate::webview_memory::attach(&window, true);
    let token = NEXT.fetch_add(1, Ordering::Relaxed);
    OPEN.lock().unwrap_or_else(|e| e.into_inner()).insert(mine.clone(), token);
    if let Err(error) = geometry(&note, size).and_then(|target| apply_geometry(&window, target)) {
        log::warn!("place note panel: {error}");
    }
    let (handle, watched) = (app.clone(), window.clone());
    window.on_window_event(move |event| match event {
        // The quick path; `watch` covers a notification that never arrives.
        WindowEvent::Focused(false) => {
            let window = watched.clone();
            tauri::async_runtime::spawn(async move {
                pause(WATCH_EVERY).await;
                let Ok(hwnd) = window.hwnd().map(|hwnd| hwnd.0 as isize) else { return };
                if open_token(window.label()) == Some(token) && window.is_visible().unwrap_or(false) && !in_front(hwnd) {
                    close(&window);
                }
            });
        }
        WindowEvent::Destroyed => {
            forget(watched.label(), token);
            announce(&handle, id, false);
        }
        _ => {}
    });
    // A page that never reports its size must not leave an invisible window behind.
    let (handle, fallback) = (app.clone(), window.clone());
    tauri::async_runtime::spawn(async move {
        pause(Duration::from_millis(2500)).await;
        if open_token(fallback.label()) == Some(token) && !fallback.is_visible().unwrap_or(true) {
            reveal(&handle, &fallback, id);
        }
    });
    Ok(true)
}

async fn pause(duration: Duration) {
    let _ = tauri::async_runtime::spawn_blocking(move || std::thread::sleep(duration)).await;
}

fn reveal(app: &AppHandle, window: &WebviewWindow, id: i64) {
    if let Err(error) = window.show().and_then(|()| window.set_focus()) {
        log::warn!("show note panel: {error}");
    }
    if let Some(token) = open_token(window.label()) {
        watch(window.clone(), token);
    }
    announce(app, id, true);
}

/// The page reports the size its content needs (logical px, text zoom included). The
/// first report shows the panel; later ones follow the content, e.g. an opened fold.
#[tauri::command]
pub async fn note_panel_fit(app: AppHandle, window: WebviewWindow, width: f64, height: f64) -> AppResult<()> {
    let id = note_id(window.label()).ok_or_else(|| AppError::Other("not a note panel".into()))?;
    if !(width.is_finite() && height.is_finite()) {
        return Err(AppError::Other("invalid note panel size".into()));
    }
    let note = app.get_webview_window(&crate::stickies::label(id))
        .ok_or_else(|| AppError::Other(crate::i18n::t("err.noteNotFound")))?;
    apply_geometry(&window, geometry(&note, (width, height))?)?;
    if !window.is_visible()? {
        reveal(&app, &window, id);
    }
    Ok(())
}

/// Esc, the close button, or an action that ends the panel's job (hide, delete).
#[tauri::command]
pub async fn note_panel_close(window: WebviewWindow) -> AppResult<()> {
    if note_id(window.label()).is_some() {
        close(&window);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const AREA: Rect = Rect { x: 0, y: 0, w: 1920, h: 1040 };
    const WANT: (i32, i32) = (332, 590);

    #[test]
    fn labels_do_not_collide_with_note_windows() {
        assert_eq!(label(7), "notepanel-7");
        assert_eq!(note_id("notepanel-7"), Some(7));
        assert_eq!(note_id("note-7"), None);
        assert_eq!(note_id("notepanel-x"), None);
        // Note windows are found by their "note-" prefix; a panel must never match it.
        assert!(!label(7).starts_with("note-"));
        assert_eq!(note_id(&crate::stickies::label(7)), None);
    }

    #[test]
    fn opens_right_of_the_note_and_aligns_with_its_top() {
        let note = Rect { x: 100, y: 120, w: 320, h: 340 };
        assert_eq!(place(note, WANT, AREA, 8), Rect { x: 428, y: 120, w: 332, h: 590 });
    }

    #[test]
    fn flips_left_when_the_right_side_has_no_room() {
        let note = Rect { x: 1500, y: 120, w: 320, h: 340 };
        assert_eq!(place(note, WANT, AREA, 8), Rect { x: 1160, y: 120, w: 332, h: 590 });
    }

    #[test]
    fn covers_the_note_at_the_roomier_edge_when_neither_side_fits() {
        let area = Rect { x: 0, y: 0, w: 700, h: 1040 };
        let near_left = Rect { x: 40, y: 50, w: 500, h: 300 };
        assert_eq!(place(near_left, WANT, area, 8).x, 700 - 8 - 332);
        let near_right = Rect { x: 180, y: 50, w: 500, h: 300 };
        assert_eq!(place(near_right, WANT, area, 8).x, 8);
    }

    #[test]
    fn stays_inside_the_work_area_and_shrinks_when_too_tall() {
        let low = Rect { x: 100, y: 900, w: 320, h: 130 };
        assert_eq!(place(low, WANT, AREA, 8).y, 1040 - 8 - 590);
        let short = Rect { x: 0, y: 0, w: 1920, h: 400 };
        let placed = place(Rect { x: 100, y: -40, w: 320, h: 340 }, WANT, short, 8);
        assert_eq!((placed.y, placed.h), (8, 384));
    }

    #[test]
    fn works_on_a_monitor_left_of_the_primary_one() {
        let area = Rect { x: -1920, y: 0, w: 1920, h: 1040 };
        let note = Rect { x: -400, y: 200, w: 320, h: 340 };
        assert_eq!(place(note, WANT, area, 8).x, -400 - 8 - 332);
    }
}
