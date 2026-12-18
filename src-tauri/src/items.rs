//! Icons registered on a note (PRD F4-25): files, folders and shortcuts the user drops onto a
//! note or picks in a dialog, shown as a shelf of launchable icons.
//!
//! Only the path is stored; the target is never copied, moved or changed. The renderer never
//! supplies a path: paths come from the native file dialog or from WebView2's own description
//! of a drop, and every later command names an item by its database id.

use std::path::Path;

use r2d2_sqlite::rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

use crate::error::{AppError, AppResult};
use crate::state::AppState;

/// A shelf is for a handful of things at hand, not a file manager.
pub const MAX_ITEMS: usize = 60;
const MAX_PATH_CHARS: usize = 1024;
const MAX_LABEL_CHARS: usize = 80;
/// Rendered at up to 2x on a 200% display.
const ICON_PX: i32 = 64;
/// What the note renderer posts (with the dropped files attached) to register a drop.
const DROP_MESSAGE: &str = "pebblenote:item-drop";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub id: i64,
    pub path: String,
    pub label: String,
    /// The target no longer exists (moved, deleted, unplugged drive).
    pub missing: bool,
}

/// Shortcuts show their own name; everything else keeps its file name.
fn label_for(path: &str) -> String {
    let name = Path::new(path).file_name().map_or_else(|| path.to_string(), |n| n.to_string_lossy().into_owned());
    let lower = name.to_lowercase();
    let stem = [".lnk", ".url"].iter().find(|ext| lower.ends_with(*ext) && name.len() > ext.len())
        .map_or(name.as_str(), |ext| &name[..name.len() - ext.len()]);
    stem.trim().chars().take(MAX_LABEL_CHARS).collect()
}

fn acceptable(path: &str) -> bool {
    !path.is_empty()
        && path.chars().count() <= MAX_PATH_CHARS
        && !path.chars().any(char::is_control)
        && Path::new(path).is_absolute()
}

/// Network targets are not probed: a sleeping share must not stall the note.
fn missing(path: &str) -> bool {
    !path.starts_with(r"\\") && !Path::new(path).exists()
}

pub fn list(conn: &Connection, note_id: i64) -> AppResult<Vec<Item>> {
    let mut stmt = conn.prepare("SELECT id, path, label FROM note_items WHERE note_id = ?1 ORDER BY position, id")?;
    let rows = stmt
        .query_map([note_id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows.into_iter().map(|(id, path, label)| Item { id, missing: missing(&path), path, label }).collect())
}

/// Appends new targets in order. A path already on the note is skipped; returns how many were added.
pub fn add(conn: &Connection, note_id: i64, paths: &[String]) -> AppResult<usize> {
    let exists: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM notes WHERE id = ?1 AND deleted_at IS NULL)", [note_id], |r| r.get(0))?;
    if !exists {
        return Err(AppError::Other(crate::i18n::t("err.noteNotFound")));
    }
    let mut known: Vec<String> = list(conn, note_id)?.into_iter().map(|item| item.path.to_lowercase()).collect();
    let mut position: i64 = conn.query_row("SELECT coalesce(max(position), 0) FROM note_items WHERE note_id = ?1", [note_id], |r| r.get(0))?;
    let mut added = 0;
    for path in paths.iter().filter(|path| acceptable(path)) {
        let key = path.to_lowercase();
        if known.contains(&key) {
            continue;
        }
        if known.len() >= MAX_ITEMS {
            if added == 0 {
                return Err(AppError::Other(crate::i18n::tf("err.itemLimit", &[("n", &MAX_ITEMS)])));
            }
            break;
        }
        position += 1;
        conn.execute("INSERT INTO note_items (note_id, position, path, label) VALUES (?1, ?2, ?3, ?4)",
            params![note_id, position, path, label_for(path)])?;
        known.push(key);
        added += 1;
    }
    Ok(added)
}

fn target(conn: &Connection, item_id: i64) -> AppResult<(i64, String)> {
    conn.query_row("SELECT note_id, path FROM note_items WHERE id = ?1", [item_id], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?
        .ok_or_else(|| AppError::Other(crate::i18n::t("err.itemMissing")))
}

/// Returns the note the item was on.
pub fn remove(conn: &Connection, item_id: i64) -> AppResult<Option<i64>> {
    Ok(conn.query_row("DELETE FROM note_items WHERE id = ?1 RETURNING note_id", [item_id], |r| r.get(0)).optional()?)
}

/// Moves an item to `index` among its note's items (clamped). Returns the note.
pub fn move_to(conn: &mut Connection, item_id: i64, index: usize) -> AppResult<i64> {
    let tx = conn.transaction()?;
    let (note_id, _) = target(&tx, item_id)?;
    let mut ids: Vec<i64> = {
        let mut stmt = tx.prepare("SELECT id FROM note_items WHERE note_id = ?1 ORDER BY position, id")?;
        stmt.query_map([note_id], |r| r.get(0))?.collect::<Result<_, _>>()?
    };
    ids.retain(|id| *id != item_id);
    ids.insert(index.min(ids.len()), item_id);
    for (position, id) in ids.iter().enumerate() {
        tx.execute("UPDATE note_items SET position = ?2 WHERE id = ?1", params![id, position as i64 + 1])?;
    }
    tx.commit()?;
    Ok(note_id)
}

fn announce(app: &AppHandle, note_id: i64) {
    let _ = app.emit("note://items", serde_json::json!({ "id": note_id }));
}

fn register(app: &AppHandle, note_id: i64, paths: &[String]) -> AppResult<usize> {
    let _storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    let added = add(&*app.state::<AppState>().pool.get()?, note_id, paths)?;
    if added > 0 {
        announce(app, note_id);
    }
    Ok(added)
}

#[tauri::command]
pub async fn note_items_list(state: State<'_, AppState>, id: i64) -> AppResult<Vec<Item>> {
    list(&*state.pool.get()?, id)
}

/// Registers files (or folders) chosen in the system dialog. Returns the note's items.
#[tauri::command]
pub async fn note_items_pick(app: AppHandle, state: State<'_, AppState>, id: i64, folders: bool) -> AppResult<Vec<Item>> {
    use tauri_plugin_dialog::DialogExt;
    let mut dialog = app.dialog().file().set_title(crate::i18n::t(if folders { "dlg.pickItemFolders" } else { "dlg.pickItems" }));
    if let Some(window) = crate::note_panel::dialog_parent(&app, id) {
        dialog = dialog.set_parent(&window);
    }
    let picked = if folders { dialog.blocking_pick_folders() } else { dialog.blocking_pick_files() };
    let paths: Vec<String> = picked
        .unwrap_or_default()
        .into_iter()
        .filter_map(|path| path.into_path().ok())
        .map(|path| path.to_string_lossy().into_owned())
        .collect();
    if !paths.is_empty() {
        register(&app, id, &paths)?;
    }
    list(&*state.pool.get()?, id)
}

fn existing_target(state: &AppState, item_id: i64) -> AppResult<String> {
    let (_, path) = target(&*state.pool.get()?, item_id)?;
    if missing(&path) {
        return Err(AppError::Other(crate::i18n::t("err.itemMissing")));
    }
    Ok(path)
}

/// Opens the registered target the way a double-click in Explorer would.
#[tauri::command]
pub async fn note_item_open(app: AppHandle, state: State<'_, AppState>, item_id: i64) -> AppResult<()> {
    use tauri_plugin_opener::OpenerExt;
    let path = existing_target(&state, item_id)?;
    app.opener().open_path(path, None::<&str>).map_err(|e| AppError::Other(crate::i18n::tf("err.itemOpen", &[("e", &e)])))
}

/// Shows the registered target selected in its folder.
#[tauri::command]
pub async fn note_item_reveal(app: AppHandle, state: State<'_, AppState>, item_id: i64) -> AppResult<()> {
    use tauri_plugin_opener::OpenerExt;
    let path = existing_target(&state, item_id)?;
    app.opener().reveal_item_in_dir(path).map_err(|e| AppError::Other(crate::i18n::tf("err.itemOpen", &[("e", &e)])))
}

#[tauri::command]
pub async fn note_item_remove(app: AppHandle, state: State<'_, AppState>, item_id: i64) -> AppResult<()> {
    let _storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    if let Some(note_id) = remove(&*state.pool.get()?, item_id)? {
        announce(&app, note_id);
    }
    Ok(())
}

#[tauri::command]
pub async fn note_item_move(app: AppHandle, state: State<'_, AppState>, item_id: i64, index: usize) -> AppResult<()> {
    let _storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    let note_id = move_to(&mut *state.pool.get()?, item_id, index)?;
    announce(&app, note_id);
    Ok(())
}

/// The target's shell icon as PNG bytes.
#[tauri::command]
pub async fn note_item_icon(state: State<'_, AppState>, item_id: i64) -> AppResult<tauri::ipc::Response> {
    let (_, path) = target(&*state.pool.get()?, item_id)?;
    // The shell wants a single-threaded apartment; a short-lived thread keeps that off the pool.
    let (tx, rx) = tauri::async_runtime::channel(1);
    std::thread::Builder::new().name("note-item-icon".into()).spawn(move || {
        let _ = tx.blocking_send(icon_png(&path, ICON_PX));
    })?;
    let mut rx = rx;
    let png = rx.recv().await.ok_or_else(|| AppError::Other("icon extraction was interrupted".into()))??;
    Ok(tauri::ipc::Response::new(png))
}

/// Explorer's icon for a file, folder, drive or shortcut.
fn icon_png(path: &str, size: i32) -> AppResult<Vec<u8>> {
    use windows::Win32::Foundation::SIZE;
    use windows::Win32::Graphics::Gdi::{
        BI_RGB, BITMAPINFO, BITMAPINFOHEADER, CreateCompatibleDC, DIB_RGB_COLORS, DeleteDC, DeleteObject, GetDIBits, HGDIOBJ,
    };
    use windows::Win32::System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx, CoUninitialize};
    use windows::Win32::UI::Shell::{IShellItemImageFactory, SHCreateItemFromParsingName, SIIGBF_BIGGERSIZEOK, SIIGBF_ICONONLY};
    use windows::core::HSTRING;

    struct Apartment(bool);
    impl Drop for Apartment {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }
    let _apartment = Apartment(unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok());
    let shell = |error: windows::core::Error| AppError::Other(format!("shell icon: {error}"));
    let factory: IShellItemImageFactory = unsafe { SHCreateItemFromParsingName(&HSTRING::from(path), None) }.map_err(shell)?;
    let bitmap = unsafe { factory.GetImage(SIZE { cx: size, cy: size }, SIIGBF_ICONONLY | SIIGBF_BIGGERSIZEOK) }.map_err(shell)?;

    let side = size as usize;
    let mut pixels = vec![0u8; side * side * 4];
    let mut info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: size,
            // Negative height: rows come top-down.
            biHeight: -size,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let copied = unsafe {
        let dc = CreateCompatibleDC(None);
        let rows = GetDIBits(dc, bitmap, 0, size as u32, Some(pixels.as_mut_ptr().cast()), &mut info, DIB_RGB_COLORS);
        let _ = DeleteDC(dc);
        let _ = DeleteObject(HGDIOBJ(bitmap.0));
        rows
    };
    if copied == 0 {
        return Err(AppError::Other("shell icon: no pixels".into()));
    }
    straighten(&mut pixels);
    let image = image::RgbaImage::from_raw(size as u32, size as u32, pixels).ok_or_else(|| AppError::Other("shell icon: bad size".into()))?;
    crate::imaging::encode_png(&image)
}

/// Shell bitmaps are premultiplied BGRA; PNG wants straight RGBA. An icon without any alpha
/// (old 24-bit icons) is opaque rather than invisible.
fn straighten(pixels: &mut [u8]) {
    let opaque = pixels.as_chunks::<4>().0.iter().all(|p| p[3] == 0);
    for p in pixels.as_chunks_mut::<4>().0 {
        p.swap(0, 2);
        if opaque {
            p[3] = 255;
        } else if p[3] > 0 && p[3] < 255 {
            let alpha = u32::from(p[3]);
            for channel in &mut p[..3] {
                *channel = ((u32::from(*channel) * 255 + alpha / 2) / alpha).min(255) as u8;
            }
        }
    }
}

/// Lets the note renderer register dropped files. HTML drag and drop never reveals a path, so
/// the renderer posts the dropped `File` objects to WebView2, which reports where they are.
pub(crate) fn watch_drops(window: &WebviewWindow, note_id: i64) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{ICoreWebView2File, ICoreWebView2WebMessageReceivedEventArgs2};
    use webview2_com::{WebMessageReceivedEventHandler, take_pwstr};
    use windows::core::{Interface, PWSTR};

    let app = window.app_handle().clone();
    let webview: &tauri::Webview = window.as_ref();
    let hooked = webview.with_webview(move |native| {
        let handler = WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            let mut message = PWSTR::null();
            // Tauri's own IPC messages are not ours; a non-string message is simply ignored.
            if unsafe { args.TryGetWebMessageAsString(&mut message) }.is_err() || take_pwstr(message) != DROP_MESSAGE {
                return Ok(());
            }
            let mut paths = Vec::new();
            if let Ok(objects) = args.cast::<ICoreWebView2WebMessageReceivedEventArgs2>().and_then(|args| unsafe { args.AdditionalObjects() }) {
                let mut count = 0;
                let _ = unsafe { objects.Count(&mut count) };
                for index in 0..count.min(MAX_ITEMS as u32) {
                    let Ok(file) = unsafe { objects.GetValueAtIndex(index) }.and_then(|object| object.cast::<ICoreWebView2File>()) else { continue };
                    let mut path = PWSTR::null();
                    if unsafe { file.Path(&mut path) }.is_ok() {
                        paths.push(take_pwstr(path));
                    }
                }
            }
            if !paths.is_empty() {
                // Storage work stays off the UI thread that delivered the message.
                let app = app.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    if let Err(error) = register(&app, note_id, &paths) {
                        log::warn!("register dropped items on note {note_id}: {error}");
                        let _ = app.emit_to(crate::stickies::label(note_id), "note://items-error", error.to_string());
                    }
                });
            }
            Ok(())
        }));
        let result = (|| -> windows::core::Result<()> {
            let core = unsafe { native.controller().CoreWebView2() }?;
            let mut token = 0i64;
            unsafe { core.add_WebMessageReceived(&handler, &mut token) }
        })();
        if let Err(error) = result {
            log::warn!("note item drops are unavailable: {error}");
        }
    });
    if let Err(error) = hooked {
        log::warn!("note item drops are unavailable: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{migrations, notes};

    fn conn() -> Connection {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        migrations::run(&mut conn).unwrap();
        conn
    }

    fn paths(items: &[Item]) -> Vec<&str> {
        items.iter().map(|item| item.path.as_str()).collect()
    }

    #[test]
    fn labels_drop_the_shortcut_extension_only() {
        assert_eq!(label_for(r"C:\Users\me\Desktop\게임.lnk"), "게임");
        assert_eq!(label_for(r"C:\Users\me\Desktop\Site.URL"), "Site");
        assert_eq!(label_for(r"C:\Tools\notepad.exe"), "notepad.exe");
        assert_eq!(label_for(r"D:\Projects\pebblenote"), "pebblenote");
        assert_eq!(label_for(r"D:\"), r"D:\");
        assert_eq!(label_for(r"C:\x\.lnk"), ".lnk");
        assert_eq!(label_for(&format!(r"C:\{}.txt", "가".repeat(200))).chars().count(), MAX_LABEL_CHARS);
    }

    #[test]
    fn items_keep_their_order_skip_duplicates_and_refuse_unusable_paths() {
        let c = conn();
        let note = notes::create(&c, &notes::NewNote { at: 1, ..Default::default() }).unwrap();
        let input = [r"C:\a.lnk".to_string(), r"relative\b.txt".into(), r"C:\b".into(), r"c:\A.LNK".into(), "C:\\bad\u{7}".into(), String::new()];
        assert_eq!(add(&c, note.id, &input).unwrap(), 2);
        assert_eq!(add(&c, note.id, &[r"C:\B".into(), r"C:\c.exe".into()]).unwrap(), 1, "the same target is registered once");
        let items = list(&c, note.id).unwrap();
        assert_eq!(paths(&items), [r"C:\a.lnk", r"C:\b", r"C:\c.exe"]);
        assert_eq!(items.iter().map(|item| item.label.as_str()).collect::<Vec<_>>(), ["a", "b", "c.exe"]);
        assert!(add(&c, 9999, &[r"C:\x".into()]).is_err(), "no such note");
    }

    #[test]
    fn items_move_within_their_note_and_leave_with_it() {
        let mut c = conn();
        let note = notes::create(&c, &notes::NewNote { at: 1, ..Default::default() }).unwrap();
        let other = notes::create(&c, &notes::NewNote { at: 2, ..Default::default() }).unwrap();
        add(&c, note.id, &[r"C:\1".into(), r"C:\2".into(), r"C:\3".into()]).unwrap();
        add(&c, other.id, &[r"C:\other".into()]).unwrap();
        let ids: Vec<i64> = list(&c, note.id).unwrap().iter().map(|item| item.id).collect();
        assert_eq!(move_to(&mut c, ids[2], 0).unwrap(), note.id);
        assert_eq!(paths(&list(&c, note.id).unwrap()), [r"C:\3", r"C:\1", r"C:\2"]);
        move_to(&mut c, ids[2], 99).unwrap();
        assert_eq!(paths(&list(&c, note.id).unwrap()), [r"C:\1", r"C:\2", r"C:\3"]);
        assert_eq!(paths(&list(&c, other.id).unwrap()), [r"C:\other"], "another note's shelf is untouched");
        assert_eq!(remove(&c, ids[1]).unwrap(), Some(note.id));
        assert_eq!(remove(&c, ids[1]).unwrap(), None);
        assert!(move_to(&mut c, ids[1], 0).is_err());
        assert_eq!(paths(&list(&c, note.id).unwrap()), [r"C:\1", r"C:\3"]);

        // A trashed note keeps its shelf (it can be restored); purging removes it.
        notes::trash(&c, note.id, 5).unwrap();
        assert_eq!(list(&c, note.id).unwrap().len(), 2);
        assert!(add(&c, note.id, &[r"C:\late".into()]).is_err(), "nothing is added to a trashed note");
        c.execute("DELETE FROM notes WHERE id = ?1", [note.id]).unwrap();
        assert!(list(&c, note.id).unwrap().is_empty());
        assert_eq!(list(&c, other.id).unwrap().len(), 1);
    }

    #[test]
    fn a_note_holds_a_bounded_number_of_items() {
        let c = conn();
        let note = notes::create(&c, &notes::NewNote { at: 1, ..Default::default() }).unwrap();
        let many: Vec<String> = (0..MAX_ITEMS + 5).map(|n| format!(r"C:\item{n}")).collect();
        assert_eq!(add(&c, note.id, &many).unwrap(), MAX_ITEMS, "a batch fills the shelf and stops");
        let error = add(&c, note.id, &[r"C:\one-more".into()]).unwrap_err().to_string();
        assert_eq!(error, crate::i18n::tf("err.itemLimit", &[("n", &MAX_ITEMS)]));
        assert_eq!(add(&c, note.id, &[r"C:\item0".into()]).unwrap(), 0, "a known path on a full shelf is not an error");
    }

    #[test]
    fn missing_targets_are_reported_without_probing_the_network() {
        let dir = tempfile::tempdir().unwrap();
        let present = dir.path().join("here.txt");
        std::fs::write(&present, b"x").unwrap();
        assert!(!missing(&present.to_string_lossy()));
        assert!(missing(&dir.path().join("gone.txt").to_string_lossy()));
        assert!(!missing(r"\\server\share\file.txt"));
    }

    #[test]
    fn shell_pixels_become_straight_rgba() {
        // Premultiplied BGRA: half-transparent pure red, opaque blue, fully transparent.
        let mut pixels = vec![0, 0, 128, 128, 255, 0, 0, 255, 0, 0, 0, 0];
        straighten(&mut pixels);
        assert_eq!(pixels, [255, 0, 0, 128, 0, 0, 255, 255, 0, 0, 0, 0]);
        // No alpha anywhere: an old opaque icon.
        let mut opaque = vec![10, 20, 30, 0, 40, 50, 60, 0];
        straighten(&mut opaque);
        assert_eq!(opaque, [30, 20, 10, 255, 60, 50, 40, 255]);
    }

    #[test]
    fn explorer_provides_an_icon_for_a_folder_and_none_for_a_missing_path() {
        let dir = tempfile::tempdir().unwrap();
        let png = icon_png(&dir.path().to_string_lossy(), ICON_PX).unwrap();
        let image = image::load_from_memory(&png).unwrap().to_rgba8();
        assert_eq!((image.width(), image.height()), (ICON_PX as u32, ICON_PX as u32));
        assert!(image.pixels().any(|p| p[3] > 0), "the folder icon has visible pixels");
        assert!(icon_png(&dir.path().join("missing.txt").to_string_lossy(), ICON_PX).is_err());
    }
}
