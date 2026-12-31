use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::clipboard::writer;
use crate::db::clips::{self, Clip, ClipDetail, ListQuery};
use crate::db::notes::{self, Note};
use crate::db::tags::{self, Tag};
use crate::db::{now_ms, settings};
use crate::error::{AppError, AppResult};
use crate::i18n::{t, tf};
use crate::shortcuts::{self, Action};
use crate::state::AppState;
use crate::{blob, flyout, imaging, stickies};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    version: String,
    data_dir: String,
    capture_paused: bool,
}

#[tauri::command]
pub fn app_info(app: AppHandle, state: State<'_, AppState>) -> AppResult<AppInfo> {
    Ok(AppInfo {
        version: app.package_info().version.to_string(),
        data_dir: state.paths.root.display().to_string(),
        capture_paused: state.is_capture_paused(),
    })
}

#[tauri::command]
pub fn capture_set_paused(app: AppHandle, state: State<'_, AppState>, paused: bool) {
    if crate::lifecycle::is_transitioning() { return; }
    // Resuming by hand is consent too: the welcome screen is not needed any more.
    if !paused
        && let Err(e) = state.pool.get().map_err(AppError::from)
            .and_then(|conn| settings::set(&conn, settings::ONBOARDING_DONE, &true)) {
            log::warn!("record onboarding: {e}");
        }
    crate::tray::set_capture_paused(&app, paused);
}

/// Finishes the welcome screen (PRD-0.2 C-01): recording starts now, and launch at login
/// follows the user's choice. Returns the resulting launch-at-login state.
#[tauri::command]
pub async fn onboarding_finish(app: AppHandle, state: State<'_, AppState>, autostart: bool) -> AppResult<crate::autostart::Status> {
    settings::set(&*state.pool.get()?, settings::ONBOARDING_DONE, &true)?;
    crate::tray::set_capture_paused(&app, false);
    // The startup refresh may still hold the launch-at-login worker; retry briefly.
    let mut status = crate::autostart::set_enabled(app.clone(), autostart).await;
    for _ in 0..10 {
        if !status.autostart_busy || status.autostart == Some(autostart) { break; }
        tokio_sleep(std::time::Duration::from_millis(300)).await;
        status = crate::autostart::set_enabled(app.clone(), autostart).await;
    }
    if let Some(window) = app.get_webview_window(crate::panels::WELCOME) {
        let _ = window.close();
    }
    Ok(status)
}

async fn tokio_sleep(duration: std::time::Duration) {
    let _ = tauri::async_runtime::spawn_blocking(move || std::thread::sleep(duration)).await;
}

#[tauri::command]
pub fn capture_health(state: State<'_, AppState>) -> crate::clipboard::health::CaptureHealthSnapshot {
    state.capture_health()
}

// Commands that touch the database or files run on the async runtime: Tauri runs plain
// `#[tauri::command]` functions on the main (UI) thread, where a slow search would stall
// every window and the desktop-attached notes (PRD-0.2 B-01).
#[tauri::command(async)]
pub fn clips_list(state: State<'_, AppState>, query: ListQuery) -> AppResult<Vec<Clip>> {
    #[cfg(feature = "native-validation")]
    {
        let lengths = query.query.as_ref().map(|text| (text.len(), text.chars().count()));
        crate::validation::search_trace::observe(
            &state.pool, "clips_list", lengths,
            |conn| clips::list(conn, &query), Vec::len,
        )
    }
    #[cfg(not(feature = "native-validation"))]
    {
        clips::list(&*state.pool.get()?, &query)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipStats {
    total: i64,
    retention_days: u32,
    capture_paused: bool,
}

#[tauri::command(async)]
pub fn clips_stats(state: State<'_, AppState>) -> AppResult<ClipStats> {
    #[cfg(feature = "native-validation")]
    {
        crate::validation::search_trace::observe(
            &state.pool, "clips_stats", None,
            |conn| Ok(ClipStats {
                total: clips::count(conn)?,
                retention_days: settings::get_or(conn, settings::RETENTION_DAYS, settings::DEFAULT_RETENTION_DAYS)?,
                capture_paused: state.is_capture_paused(),
            }),
            |_| 1,
        )
    }
    #[cfg(not(feature = "native-validation"))]
    {
        let conn = state.pool.get()?;
        Ok(ClipStats {
            total: clips::count(&conn)?,
            retention_days: settings::get_or(&conn, settings::RETENTION_DAYS, settings::DEFAULT_RETENTION_DAYS)?,
            capture_paused: state.is_capture_paused(),
        })
    }
}

/// Writes the clip to the clipboard and moves it to the top of the history.
fn copy_to_clipboard(app: &AppHandle, state: &AppState, id: i64) -> AppResult<()> {
    let content = clips::content(&*state.pool.get()?, id)?.ok_or_else(|| AppError::Other(t("err.clipNotFound")))?;
    writer::write(state, &content)?;
    clips::mark_used(&*state.pool.get()?, id, now_ms())?;
    let _ = app.emit("clip://updated", serde_json::json!({ "id": id }));
    Ok(())
}

#[tauri::command]
/// Copies without closing the flyout, so several actions can follow (Enter = copy + paste + close).
pub async fn clip_copy(app: AppHandle, state: State<'_, AppState>, id: i64) -> AppResult<()> {
    copy_to_clipboard(&app, &state, id)
}

/// Copies, hides the flyout, and pastes into the previously active window (PRD F3-7).
/// Returns false when the paste could not be delivered; the clip is still on the clipboard and
/// the flyout stays open so it can show the fallback toast (it hides itself afterwards).
#[tauri::command]
pub async fn clip_paste(app: AppHandle, state: State<'_, AppState>, id: i64) -> AppResult<bool> {
    copy_to_clipboard(&app, &state, id)?;
    Ok(flyout::paste_into_previous(&app))
}

/// Like `clip_paste`, but writes only the plain text, dropping stored HTML formatting (PRD F2-3).
#[tauri::command]
pub async fn clip_paste_plain(app: AppHandle, state: State<'_, AppState>, id: i64) -> AppResult<bool> {
    let mut content = clips::content(&*state.pool.get()?, id)?.ok_or_else(|| AppError::Other(t("err.clipNotFound")))?;
    content.html = None;
    writer::write(&state, &content)?;
    clips::mark_used(&*state.pool.get()?, id, now_ms())?;
    let _ = app.emit("clip://updated", serde_json::json!({ "id": id }));
    Ok(flyout::paste_into_previous(&app))
}

/// End of a card drag in the flyout: if the cursor is outside the flyout, the clip becomes a
/// sticky note at the drop point (PRD F3-11; new notes spawn at the cursor). None if dropped
/// back inside the flyout.
#[tauri::command]
pub async fn clip_drop_to_desktop(app: AppHandle, state: State<'_, AppState>, id: i64) -> AppResult<Option<Note>> {
    let Some(cursor) = flyout::cursor_outside_pos(&app) else {
        return Ok(None);
    };
    clip_to_note_at(&app, &state, id, Some(cursor)).map(Some)
}

#[tauri::command(async)]
pub fn clip_pin(app: AppHandle, state: State<'_, AppState>, id: i64, pinned: bool) -> AppResult<Option<Clip>> {
    let conn = state.pool.get()?;
    clips::set_pinned(&conn, id, pinned)?;
    let _ = app.emit("clip://updated", serde_json::json!({ "id": id }));
    clips::get(&conn, id)
}

#[tauri::command]
pub async fn clip_delete(app: AppHandle, state: State<'_, AppState>, ids: Vec<i64>) -> AppResult<usize> {
    let _storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    let n = clips::delete(&*state.pool.get()?, &ids)?;
    let _ = app.emit("clip://removed", serde_json::json!({ "ids": ids }));
    let _ = app.emit("tags://changed", ());
    Ok(n)
}

#[tauri::command(async)]
pub fn clip_detail(state: State<'_, AppState>, id: i64) -> AppResult<ClipDetail> {
    clips::detail(&*state.pool.get()?, id)?.ok_or_else(|| AppError::Other(t("err.clipNotFound")))
}

#[tauri::command(async)]
pub fn tags_list(state: State<'_, AppState>) -> AppResult<Vec<Tag>> {
    tags::list(&*state.pool.get()?)
}

#[tauri::command(async)]
pub fn tag_create(
    app: AppHandle,
    state: State<'_, AppState>,
    name: String,
    color: Option<String>,
) -> AppResult<Tag> {
    let tag = tags::create(&*state.pool.get()?, &name, color.as_deref(), now_ms())?;
    let _ = app.emit("tags://changed", ());
    Ok(tag)
}

#[tauri::command(async)]
pub fn tag_update(
    app: AppHandle,
    state: State<'_, AppState>,
    id: i64,
    name: Option<String>,
    color: Option<String>,
) -> AppResult<Tag> {
    let tag = tags::update(&*state.pool.get()?, id, name.as_deref(), color.as_deref())?;
    let _ = app.emit("tags://changed", ());
    Ok(tag)
}

#[tauri::command(async)]
pub fn tag_delete(app: AppHandle, state: State<'_, AppState>, id: i64) -> AppResult<bool> {
    let _storage = crate::storage::lock();
    let mut conn = state.pool.get()?;
    let deleted = tags::delete(&conn, id)?;
    let pruned_rules = if deleted {
        settings::prune_tag_from_app_rules(&mut conn, id)?
    } else {
        None
    };
    drop(conn);
    if let Some(rules) = pruned_rules.clone() {
        state.set_app_rules(rules);
    }
    drop(_storage);
    if deleted {
        crate::tag_panel::prune_deleted_tag(&app, id);
        let _ = app.emit("tags://changed", ());
        let _ = app.emit("clip://updated", serde_json::json!({ "tagDeleted": id }));
        if pruned_rules.is_some() {
            broadcast_settings(&app);
        }
    }
    Ok(deleted)
}

#[tauri::command(async)]
pub fn clip_tag_toggle(
    app: AppHandle,
    state: State<'_, AppState>,
    clip_id: i64,
    tag_id: i64,
    assigned: bool,
) -> AppResult<Option<Clip>> {
    let conn = state.pool.get()?;
    tags::set_clip_tag(&conn, clip_id, tag_id, assigned, now_ms())?;
    let _ = app.emit("tags://changed", ());
    let _ = app.emit("clip://updated", serde_json::json!({ "id": clip_id }));
    clips::get(&conn, clip_id)
}

#[tauri::command(async)]
pub fn clips_tag_many(
    app: AppHandle,
    state: State<'_, AppState>,
    clip_ids: Vec<i64>,
    tag_id: i64,
    assigned: bool,
) -> AppResult<usize> {
    let changed = tags::set_clip_tag_many(&*state.pool.get()?, &clip_ids, tag_id, assigned, now_ms())?;
    let _ = app.emit("tags://changed", ());
    let _ = app.emit("clip://updated", serde_json::json!({ "ids": clip_ids }));
    Ok(changed)
}

#[tauri::command]
pub fn flyout_hide(app: AppHandle) {
    flyout::hide(&app);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShortcutEntry {
    action: Action,
    accelerator: String,
}

#[tauri::command(async)]
pub fn shortcuts_get(app: AppHandle) -> AppResult<Vec<ShortcutEntry>> {
    Action::ALL
        .into_iter()
        .map(|action| Ok(ShortcutEntry { action, accelerator: shortcuts::current(&app, action)? }))
        .collect()
}

#[tauri::command]
pub fn shortcut_set(app: AppHandle, action: Action, accelerator: String) -> AppResult<String> {
    shortcuts::set(&app, action, &accelerator)
}

// ---- Sticky notes (PRD F4) ----

#[tauri::command(async)]
pub fn note_get(state: State<'_, AppState>, id: i64) -> AppResult<Note> {
    notes::get(&*state.pool.get()?, id)?.ok_or_else(|| AppError::Other(t("err.noteNotFound")))
}

#[tauri::command]
pub async fn note_create(app: AppHandle, near_id: Option<i64>) -> AppResult<Note> {
    stickies::create(&app, near_id, None)
}

#[tauri::command]
pub async fn note_update_content(
    app: AppHandle,
    state: State<'_, AppState>,
    id: i64,
    doc: String,
    content_text: String,
    content_md: String,
    blob_hashes: Vec<String>,
) -> AppResult<()> {
    let _storage = crate::storage::lock();
    let mut conn = state.pool.get()?;
    let title = notes::get(&conn, id)?.ok_or_else(|| AppError::Other(t("err.noteNotFound")))?.title;
    let content = notes::Content { doc: &doc, text: &content_text, markdown: &content_md, blobs: &blob_hashes };
    notes::save_editor(&mut conn, id, &title, &content, now_ms())?;
    crate::drafts::clear_saved(&state.paths, id, &title, &content)?;
    let _ = app.emit("note://changed", serde_json::json!({ "id": id }));
    Ok(())
}

#[tauri::command]
pub async fn note_patch(app: AppHandle, state: State<'_, AppState>, id: i64, patch: notes::Patch) -> AppResult<Note> {
    let _storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    let mut conn = state.pool.get()?;
    let tx = conn.transaction()?;
    let choices = patch.background_choices.as_deref().map(notes::validate_background_choices).transpose()?;
    let added_bg = if let Some(choices) = &choices {
        for hash in choices.iter().rev() { settings::add_note_background(&tx, hash)?; }
        !choices.is_empty()
    } else if let Some(hash) = patch.background.as_deref().filter(|h| blob::is_valid_hash(h)) {
        settings::add_note_background(&tx, hash)?;
        true
    } else {
        false
    };
    notes::patch(&tx, id, &patch, now_ms())?;
    let note = notes::get(&tx, id)?.ok_or_else(|| AppError::Other(t("err.noteNotFound")))?;
    tx.commit()?;
    drop(conn);
    drop(_storage);
    let on_top_result = if let Some(on_top) = patch.always_on_top {
        stickies::set_always_on_top(&app, id, on_top)
    } else {
        Ok(())
    };
    let surface_result = if patch.bg_transparent.is_some() || patch.bg_opacity.is_some() {
        stickies::set_surface_transparency(&app, id, note.effective_bg_opacity() < 100)
    } else {
        Ok(())
    };
    // The DB is committed: refresh the surface even if the native setter reports an error.
    let _ = app.emit("note://changed", serde_json::json!({ "id": id }));
    if added_bg {
        broadcast_settings(&app);
    }
    on_top_result?;
    surface_result?;
    Ok(note)
}

#[tauri::command]
pub async fn note_hide(app: AppHandle, id: i64) -> AppResult<()> {
    crate::lifecycle::hide(&app, id).await
}

#[tauri::command]
pub async fn note_delete(app: AppHandle, id: i64) -> AppResult<()> {
    crate::lifecycle::trash(&app, id).await
}

/// One atomic editor snapshot (title, rich document, derived text and image references).
#[tauri::command]
// Storage operations run on Tauri's async executor: window creation holds the same
// mutex while waiting for the native UI thread. A synchronous IPC handler waiting
// for that mutex on the UI thread would deadlock creation and renderer recovery.
#[allow(clippy::too_many_arguments)]
pub async fn note_save(
    app: AppHandle, state: State<'_, AppState>, id: i64, title: String,
    doc: String, content_text: String, content_md: String, blob_hashes: Vec<String>,
    checkpoint_failed: Option<bool>, session: Option<String>, title_edited: Option<bool>,
    draft_at: Option<i64>,
) -> AppResult<()> {
    let _storage = crate::storage::lock();
    let mut conn = state.pool.get()?;
    let content = notes::Content { doc: &doc, text: &content_text, markdown: &content_md, blobs: &blob_hashes };
    commit_note_save(
        &mut conn,
        &state.paths,
        id,
        &title,
        &content,
        checkpoint_failed == Some(true),
        session.as_deref().unwrap_or_default(),
        title_edited != Some(false),
        draft_at,
        now_ms(),
    )?;
    let _ = app.emit("note://changed", serde_json::json!({ "id": id }));
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn commit_note_save(
    conn: &mut r2d2_sqlite::rusqlite::Connection,
    paths: &crate::paths::AppPaths,
    id: i64,
    title: &str,
    content: &notes::Content<'_>,
    checkpoint_failed: bool,
    session: &str,
    title_edited: bool,
    draft_at: Option<i64>,
    saved_at: i64,
) -> AppResult<()> {
    let failed_draft_at = if checkpoint_failed {
        match draft_at {
            Some(at) if at >= 0 => Some(at),
            _ => return Err(AppError::Other("Missing or invalid draft timestamp for failed checkpoint save".into())),
        }
    } else {
        None
    };
    notes::validate_content(content)?;
    let identity = notes::active_identity(conn, id)?
        .ok_or_else(|| AppError::Other(t("err.noteNotFound")))?;
    // The recovery journal could not take this revision; the database save still goes ahead,
    // after moving aside any older (not newer) journal record. If the DB write fails, restore it.
    let superseded = if let Some(at) = failed_draft_at {
        crate::drafts::supersede_before_save_for(paths, identity, session, at)?
    } else {
        None
    };
    let new_title = title_edited.then_some(title);
    if let Err(save_error) = notes::save_revision(conn, id, new_title, content, saved_at) {
        if let Some(superseded) = superseded {
            let kept = superseded.kept_path().to_path_buf();
            if let Err(restore_error) = superseded.restore() {
                return Err(AppError::Other(format!(
                    "{save_error}; failed to restore superseded draft {}: {restore_error}",
                    kept.display()
                )));
            }
        }
        return Err(save_error);
    }
    if let Some(at) = failed_draft_at {
        crate::drafts::record_commit_watermark(paths, identity, at)?;
    } else {
        crate::drafts::clear_saved(paths, id, title, content)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn note_draft_get(
    window: tauri::WebviewWindow, state: State<'_, AppState>, id: i64, session: String,
) -> AppResult<crate::drafts::RecoveryState> {
    if window.label() != stickies::label(id) { return Err(AppError::Other("Wrong note checkpoint owner".into())); }
    let _storage = crate::storage::lock();
    let note = notes::active_identity(&*state.pool.get()?, id)?
        .ok_or_else(|| AppError::Other(t("err.noteNotFound")))?;
    crate::drafts::open(&state.paths, note, &session)
}

#[tauri::command]
pub async fn note_draft_put(
    window: tauri::WebviewWindow, state: State<'_, AppState>, id: i64, session: String,
    revision: u64, draft: crate::drafts::Draft,
) -> AppResult<crate::drafts::Receipt> {
    if window.label() != stickies::label(id) { return Err(AppError::Other("Wrong note checkpoint owner".into())); }
    let _storage = crate::storage::lock();
    let note = notes::active_identity(&*state.pool.get()?, id)?
        .ok_or_else(|| AppError::Other(t("err.noteNotFound")))?;
    crate::drafts::put(&state.paths, note, session, revision, draft)
}

#[tauri::command]
pub async fn notes_toggle_all(app: AppHandle) -> AppResult<bool> {
    stickies::toggle_all(&app)
}

/// Turns a clipboard entry into a new sticky note without closing the flyout (PRD F3 `Ctrl+M`, scenario S4).
#[tauri::command]
pub async fn clip_to_note(app: AppHandle, state: State<'_, AppState>, id: i64) -> AppResult<Note> {
    let cursor = app.cursor_position().ok().map(|c| (c.x, c.y));
    clip_to_note_at(&app, &state, id, cursor)
}

fn clip_to_note_at(app: &AppHandle, state: &AppState, id: i64, cursor: Option<(f64, f64)>) -> AppResult<Note> {
    let storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    let content = clips::content(&*state.pool.get()?, id)?.ok_or_else(|| AppError::Other(t("err.clipNotFound")))?;
    if content.kind == "files"
        && let Some(hash) = &content.blob_hash {
            store_file_original(state, hash, content.text.as_deref().unwrap_or_default());
        }
    let (doc, text, blobs) = note_doc_from_clip(&content);
    let store = blob::BlobStore::new(&state.paths);
    for hash in &blobs { store.lease_upload(hash)?; }
    drop(storage);
    let markdown = match (content.kind.as_str(), blobs.first()) {
        ("image" | "files", Some(hash)) => format!("![](http://mmblob.localhost/orig/{hash})"),
        ("code", _) => format!("```\n{text}\n```"),
        _ => text.clone(),
    };
    let doc = doc.to_string();
    stickies::create_with_focus(
        app,
        None,
        Some(stickies::Content { doc: &doc, text: &text, markdown: &markdown, blobs: &blobs }),
        false,
        cursor,
    )
}

/// A copied image file only has thumb/preview derivatives in the blob store; the original bytes
/// live at the file's path. Store a full-size original so the note does not depend on that file
/// (if it is gone, `orig` falls back to the 1024 px preview).
fn store_file_original(state: &AppState, hash: &str, path: &str) {
    let store = blob::BlobStore::new(&state.paths);
    let wants_gif = path.trim().to_ascii_lowercase().ends_with(".gif");
    if store.original(hash).exists() && (!wants_gif || store.gif(hash).exists()) {
        return;
    }
    let result = (|| -> AppResult<()> {
        let bytes = stickies::read_image_bytes(std::path::Path::new(path.trim()))?;
        let rgba = imaging::decode(&bytes)?;
        // The file changed since it was copied: keep the preview the clip was captured with.
        if imaging::content_hash(&bytes, &rgba) != hash {
            return Ok(());
        }
        if imaging::is_gif(&bytes) {
            store.put_gif(hash, &bytes)?;
        }
        if imaging::is_png(&bytes) {
            store.put_original(hash, &bytes)
        } else {
            store.put_original(hash, &imaging::encode_png(&rgba)?)
        }
    })();
    if let Err(e) = result {
        log::warn!("image file original for note: {e}");
    }
}

/// `files` clips with a blob hash are a single copied image file (see ingest), shown as images.
fn note_doc_from_clip(c: &clips::ClipContent) -> (serde_json::Value, String, Vec<String>) {
    use serde_json::json;
    let text = c.text.clone().unwrap_or_default();
    let paragraph = |line: &str| {
        if line.is_empty() { json!({ "type": "paragraph" }) } else { json!({ "type": "paragraph", "content": [{ "type": "text", "text": line }] }) }
    };
    match (c.kind.as_str(), c.blob_hash.as_deref()) {
        ("image" | "files", Some(hash)) => (
            json!({ "type": "doc", "content": [
                { "type": "image", "attrs": { "src": format!("http://mmblob.localhost/orig/{hash}") } },
                { "type": "paragraph" }
            ]}),
            String::new(),
            vec![hash.to_string()],
        ),
        ("code", _) => (
            json!({ "type": "doc", "content": [{ "type": "codeBlock", "content": [{ "type": "text", "text": text }] }] }),
            text,
            Vec::new(),
        ),
        _ => (json!({ "type": "doc", "content": text.lines().map(paragraph).collect::<Vec<_>>() }), text, Vec::new()),
    }
}

#[derive(Serialize)]
pub struct BlobRef {
    hash: String,
    url: String,
}

/// Stores an image pasted or dropped into a note; the raw bytes arrive as the request body.
#[tauri::command]
pub async fn blob_put(state: State<'_, AppState>, request: tauri::ipc::Request<'_>) -> AppResult<BlobRef> {
    let _storage = crate::storage::lock();
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(AppError::Other(t("err.noImageData")));
    };
    if bytes.len() > imaging::MAX_IMAGE_BYTES {
        return Err(AppError::Other(t("err.imageTooLarge")));
    }
    let rgba = imaging::decode(bytes)?;
    let hash = imaging::content_hash(bytes, &rgba);
    let store = blob::BlobStore::new(&state.paths);
    if imaging::is_png(bytes) {
        store.put_original(&hash, bytes)?;
    } else {
        store.put_original(&hash, &imaging::encode_png(&rgba)?)?;
    }
    if imaging::is_gif(bytes) {
        store.put_gif(&hash, bytes)?;
    }
    store.put_derivatives(&hash, &rgba)?;
    store.lease_upload(&hash)?;
    Ok(BlobRef { url: format!("http://mmblob.localhost/orig/{hash}"), hash })
}

// ---- Memo library (PRD F5) ----

#[tauri::command(async)]
pub fn notes_list(
    state: State<'_, AppState>,
    filter: notes::Filter,
    query: Option<String>,
    sort: notes::Sort,
) -> AppResult<Vec<Note>> {
    notes::list(&*state.pool.get()?, filter, query.as_deref(), sort)
}

#[tauri::command(async)]
pub fn notes_page(
    state: State<'_, AppState>, filter: notes::Filter, query: Option<String>, sort: notes::Sort,
    offset: u32, limit: u32,
) -> AppResult<notes::SummaryPage> {
    notes::page(&*state.pool.get()?, filter, query.as_deref(), sort, offset, limit)
}

#[tauri::command]
pub async fn note_show(app: AppHandle, id: i64) -> AppResult<()> {
    stickies::show(&app, id)
}

#[tauri::command]
pub async fn note_restore(app: AppHandle, state: State<'_, AppState>, id: i64) -> AppResult<()> {
    let _storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    notes::restore(&*state.pool.get()?, id)?;
    let _ = app.emit("note://changed", serde_json::json!({ "id": id }));
    Ok(())
}

#[tauri::command]
pub async fn note_purge(app: AppHandle, state: State<'_, AppState>, id: i64) -> AppResult<()> {
    let _storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    let conn = state.pool.get()?;
    crate::drafts::purge_note(&conn, &state.paths, id)?;
    let _ = app.emit("note://changed", serde_json::json!({ "id": id }));
    Ok(())
}

#[tauri::command]
pub fn open_panel(app: AppHandle, panel: String) {
    match panel.as_str() {
        "library" => crate::panels::open_library(&app),
        "settings" => crate::panels::open_settings(&app),
        _ => {}
    }
}

// ---- Settings (PRD F6) ----

#[derive(Serialize, serde::Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    autostart: Option<bool>,
    /// Read-only OS status; failure affects only this setting, never theme/note data.
    #[serde(skip_deserializing)]
    autostart_error: Option<String>,
    #[serde(skip_deserializing)]
    autostart_busy: Option<bool>,
    #[serde(skip_deserializing)]
    autostart_revision: Option<u64>,
    /// Design theme from design/0x-*.html: fluent | paper | neon | aurora | pop.
    theme: Option<String>,
    /// Light/dark for the Fluent theme: system | light | dark.
    mode: Option<String>,
    /// Base UI text size in px (every window scales relative to the 13px default).
    font_size: Option<u32>,
    /// Opt-in Mica backdrop for library/settings (Windows 11 + Fluent theme only).
    window_mica: Option<bool>,
    /// Read-only: whether the OS supports Mica (Windows 11 build 22000+).
    #[serde(skip_deserializing)]
    mica_supported: Option<bool>,
    /// "system" or a language code (ko, en, ja, zh-CN, zh-TW).
    language: Option<String>,
    /// Read-only: the language actually in use after resolving "system".
    #[serde(skip_deserializing)]
    resolved_language: Option<String>,
    /// Read-only: the Windows display language (what "system" resolves to).
    #[serde(skip_deserializing)]
    system_language: Option<String>,
    retention_days: Option<u32>,
    max_items: Option<u32>,
    capture_images: Option<bool>,
    /// Read-only in `settings_update`; use `set_app_exclusion` / `upsert_app_rule` for atomic updates.
    #[serde(skip_deserializing)]
    excluded_apps: Option<Vec<String>>,
    #[serde(skip_deserializing)]
    app_rules: Option<Vec<settings::AppRule>>,
    default_note_color: Option<String>,
    clipboard_colors: Option<settings::ClipboardColors>,
    clipboard_tab_display: Option<String>,
    default_note_transparent: Option<bool>,
    default_note_opacity: Option<i64>,
    /// Keep title text visible while a note is inactive; header controls retain their existing policy.
    note_title_always_visible: Option<bool>,
    /// Magnetic edges between note windows; off lets notes sit close without sticking.
    note_snap: Option<bool>,
    default_note_bg: Option<notes::Background>,
    default_note_bg_choices: Option<Vec<String>>,
    #[serde(default, skip_serializing)]
    clear_default_note_bg: Option<bool>,
    note_backgrounds: Option<Vec<String>>,
    custom_app_icon: Option<String>,
    #[serde(default, skip_serializing)]
    clear_custom_app_icon: Option<bool>,
}

pub(crate) fn broadcast_settings(app: &AppHandle) {
    let Some(state) = app.try_state::<AppState>() else { return };
    if let Ok(current) = read_settings(app, &state) {
        // A restore or import can replace every stored setting at once.
        crate::note_snap::set_enabled(current.note_snap != Some(false));
        let _ = app.emit("settings://changed", &current);
    }
}

fn read_settings(app: &AppHandle, state: &AppState) -> AppResult<AppSettings> {
    let startup = crate::autostart::snapshot(app);
    let conn = state.pool.get()?;
    read_settings_from_conn(&conn, startup)
}

fn read_settings_from_conn(
    conn: &r2d2_sqlite::rusqlite::Connection,
    startup: crate::autostart::Status,
) -> AppResult<AppSettings> {
    // Before themes existed, `theme` held system/light/dark; read that as the Fluent mode.
    let stored: String = settings::get_or(conn, settings::THEME, "fluent".to_string())?;
    let (theme, legacy_mode) = if settings::MODES.contains(&stored.as_str()) { ("fluent".to_string(), Some(stored)) } else { (stored, None) };
    let mode = match legacy_mode {
        Some(m) => m,
        None => settings::get_or(conn, settings::MODE, "system".to_string())?,
    };
    Ok(AppSettings {
        autostart: startup.autostart,
        autostart_error: startup.autostart_error,
        autostart_busy: Some(startup.autostart_busy),
        autostart_revision: Some(startup.autostart_revision),
        theme: Some(theme),
        mode: Some(mode),
        font_size: Some(settings::get_or(conn, settings::FONT_SIZE, settings::DEFAULT_FONT_SIZE)?),
        window_mica: Some(settings::get_or(conn, settings::WINDOW_MICA, false)?),
        mica_supported: Some(crate::panels::mica_supported()),
        language: Some(settings::get_or(conn, settings::LANGUAGE, "system".to_string())?),
        resolved_language: Some(crate::i18n::current().code().to_string()),
        system_language: Some(crate::i18n::Lang::resolve("system").code().to_string()),
        retention_days: Some(settings::get_or(conn, settings::RETENTION_DAYS, settings::DEFAULT_RETENTION_DAYS)?),
        max_items: Some(settings::get_or(conn, settings::MAX_ITEMS, settings::DEFAULT_MAX_ITEMS)?),
        capture_images: Some(settings::get_or(conn, settings::CAPTURE_IMAGES, true)?),
        excluded_apps: Some(settings::excluded_apps(conn)?),
        app_rules: Some(settings::app_rules(conn)?),
        default_note_color: Some(settings::default_note_color(conn)?),
        clipboard_colors: Some(settings::clipboard_colors(conn)?),
        clipboard_tab_display: Some(settings::clipboard_tab_display(conn)?),
        default_note_transparent: Some(settings::default_note_transparent(conn)?),
        default_note_opacity: Some(i64::from(settings::default_note_opacity(conn)?)),
        note_title_always_visible: Some(settings::note_title_always_visible(conn)?),
        note_snap: Some(settings::note_snap(conn)?),
        default_note_bg: settings::default_note_bg(conn)?,
        default_note_bg_choices: Some(settings::default_note_bg_choices(conn)?),
        clear_default_note_bg: None,
        note_backgrounds: Some(settings::note_backgrounds(conn)?),
        custom_app_icon: settings::custom_app_icon(conn)?,
        clear_custom_app_icon: None,
    })
}

#[tauri::command]
pub async fn settings_get_all(app: AppHandle, state: State<'_, AppState>) -> AppResult<AppSettings> {
    read_settings(&app, &state)
}

#[tauri::command]
pub async fn autostart_refresh(app: AppHandle) -> crate::autostart::Status {
    crate::autostart::refresh(app).await
}

#[tauri::command]
pub async fn autostart_set(app: AppHandle, enabled: bool) -> crate::autostart::Status {
    crate::autostart::set_enabled(app, enabled).await
}

fn take_autostart_patch(patch: &mut AppSettings) -> AppResult<Option<bool>> {
    let Some(enabled) = patch.autostart.take() else { return Ok(None); };
    let other_fields = serde_json::to_value(&*patch)?.as_object()
        .is_some_and(|fields| fields.values().any(|value| !value.is_null()));
    if other_fields || patch.clear_default_note_bg.is_some() || patch.clear_custom_app_icon.is_some() {
        return Err(AppError::Other("Change startup separately from other settings.".into()));
    }
    Ok(Some(enabled))
}

fn spawn_retention(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(e) = crate::retention::run_once(&app) {
            log::warn!("retention: {e}");
        }
    });
}

struct SettingsUpdateEffects {
    effects_changed: bool,
    language_changed: Option<crate::i18n::Lang>,
    retention_changed: bool,
    icon_changed: bool,
}

fn apply_settings_patch(
    conn: &r2d2_sqlite::rusqlite::Connection,
    patch: &AppSettings,
) -> AppResult<SettingsUpdateEffects> {
    let effects_changed = patch.theme.is_some() || patch.mode.is_some() || patch.window_mica.is_some();
    if let Some(theme) = patch.theme.as_deref().filter(|&t| settings::THEMES.contains(&t)) {
        settings::set(conn, settings::THEME, &theme)?;
    }
    if let Some(mode) = patch.mode.as_deref().filter(|&m| settings::MODES.contains(&m)) {
        settings::set(conn, settings::MODE, &mode)?;
    }
    if let Some(size) = patch.font_size.filter(|s| settings::FONT_SIZES.contains(s)) {
        settings::set(conn, settings::FONT_SIZE, &size)?;
    }
    if let Some(on) = patch.window_mica {
        settings::set(conn, settings::WINDOW_MICA, &on)?;
    }
    let language_changed = match patch.language.as_deref().filter(|&l| l == "system" || crate::i18n::Lang::SETTINGS.contains(&l)) {
        Some(lang) => {
            settings::set(conn, settings::LANGUAGE, &lang)?;
            Some(crate::i18n::Lang::resolve(lang))
        }
        None => None,
    };
    let retention_changed = patch.retention_days.is_some() || patch.max_items.is_some();
    if let Some(days) = patch.retention_days {
        settings::set(conn, settings::RETENTION_DAYS, &days)?;
    }
    if let Some(max) = patch.max_items {
        settings::set(conn, settings::MAX_ITEMS, &max)?;
    }
    if let Some(on) = patch.capture_images {
        settings::set(conn, settings::CAPTURE_IMAGES, &on)?;
    }
    let icon_changed = apply_appearance_settings(conn, patch)?;
    Ok(SettingsUpdateEffects {
        effects_changed,
        language_changed,
        retention_changed,
        icon_changed,
    })
}

/// Applies the fields present in `patch` and broadcasts the result to every window.
#[tauri::command]
pub async fn settings_update(app: AppHandle, state: State<'_, AppState>, mut patch: AppSettings) -> AppResult<AppSettings> {
    validate_appearance_colors(&patch)?;
    validate_clipboard_tab_display_patch(&patch)?;
    if let Some(enabled) = take_autostart_patch(&mut patch)? {
        let status = crate::autostart::set_enabled(app.clone(), enabled).await;
        if let Some(error) = status.autostart_error {
            return Err(AppError::Other(tf("err.autostart", &[("e", &error)])));
        }
        if status.autostart_busy {
            return Err(AppError::Other(tf("err.autostart", &[("e", &"busy")])));
        }
        return read_settings(&app, &state);
    }
    let storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    let mut pooled = state.pool.get()?;
    let conn = pooled.transaction()?;
    let applied = apply_settings_patch(&conn, &patch)?;
    conn.commit()?;
    drop(pooled);
    if let Some(language) = applied.language_changed { crate::i18n::set(language); }
    if let Some(on) = patch.capture_images { state.set_capture_images(on); }
    // Native setters may synchronously dispatch to the UI thread. Never keep the
    // storage gate or a pooled connection while waiting for those setters.
    drop(storage);
    if applied.language_changed.is_some() {
        crate::apply_language(&app);
    }
    if applied.retention_changed {
        spawn_retention(&app);
    }
    if applied.effects_changed {
        crate::panels::apply_effects(&app);
    }
    if applied.icon_changed {
        crate::tray::apply_app_icon(&app);
    }
    let current = read_settings(&app, &state)?;
    crate::note_snap::set_enabled(current.note_snap != Some(false));
    let _ = app.emit("settings://changed", &current);
    Ok(current)
}

/// Picks one or more image/GIF files and adds them to the note background gallery in settings,
/// selecting the added images as the default random background choices.
#[tauri::command]
pub async fn settings_pick_backgrounds(app: AppHandle, state: State<'_, AppState>) -> AppResult<Option<AppSettings>> {
    use tauri_plugin_dialog::DialogExt;
    let mut dialog = app
        .dialog()
        .file()
        .set_title(t("dlg.pickBackground"))
        .add_filter(t("dlg.imageFilter"), stickies::IMAGE_EXTS);
    if let Some(w) = app.get_webview_window(crate::panels::SETTINGS) {
        dialog = dialog.set_parent(&w);
    }
    let Some(files) = dialog.blocking_pick_files() else { return Ok(None) };
    let paths: Vec<std::path::PathBuf> = files.into_iter().filter_map(|p| p.into_path().ok()).collect();
    if paths.is_empty() {
        return Ok(None);
    }
    if paths.len() > settings::MAX_NOTE_BACKGROUNDS {
        return Err(AppError::Other(t("err.tooManyBackgrounds")));
    }
    let _storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    let mut hashes = Vec::with_capacity(paths.len());
    for path in paths.into_iter().rev() {
        let input = stickies::read_image_file(&path)?;
        let hash = stickies::store_image(&app, &input)?;
        hashes.push(hash);
    }
    {
        let mut conn = state.pool.get()?;
        let tx = conn.transaction()?;
        for hash in &hashes {
            settings::add_note_background(&tx, hash)?;
        }
        let hash = hashes.last().expect("nonempty selected images").clone();
        let prev = settings::default_note_bg(&tx)?;
        let next = notes::Background {
            hash,
            tint: prev.as_ref().map_or(notes::DEFAULT_BG_TINT, |b| b.tint),
            blur: prev.as_ref().is_some_and(|b| b.blur),
            pos: prev.as_ref().map_or(50, |b| b.pos),
        };
        let choices: Vec<_> = hashes.iter().rev().cloned().collect();
        settings::set_default_note_background(&tx, Some(&next), &choices)?;
        tx.commit()?;
    }
    let current = read_settings(&app, &state)?;
    let _ = app.emit("settings://changed", &current);
    Ok(Some(current))
}

/// Adds the current clipboard image/GIF to the note background gallery and makes it the default.
#[tauri::command]
pub async fn settings_background_from_clipboard(app: AppHandle, state: State<'_, AppState>) -> AppResult<AppSettings> {
    let _storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    let input = stickies::read_clipboard_image()?;
    let hash = stickies::store_image(&app, &input)?;
    {
        let mut conn = state.pool.get()?;
        let tx = conn.transaction()?;
        settings::add_note_background(&tx, &hash)?;
        let prev = settings::default_note_bg(&tx)?;
        let next = notes::Background {
            hash,
            tint: prev.as_ref().map_or(notes::DEFAULT_BG_TINT, |b| b.tint),
            blur: prev.as_ref().is_some_and(|b| b.blur),
            pos: prev.as_ref().map_or(50, |b| b.pos),
        };
        settings::set_default_note_background(&tx, Some(&next), std::slice::from_ref(&next.hash))?;
        tx.commit()?;
    }
    let current = read_settings(&app, &state)?;
    let _ = app.emit("settings://changed", &current);
    Ok(current)
}

/// Removes an image from the note background gallery (and clears default if it was active).
#[tauri::command]
pub async fn settings_remove_background(app: AppHandle, state: State<'_, AppState>, hash: String) -> AppResult<AppSettings> {
    let _storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    let conn = state.pool.get()?;
    settings::remove_note_background(&conn, &hash)?;
    drop(conn);
    let current = read_settings(&app, &state)?;
    let _ = app.emit("settings://changed", &current);
    Ok(current)
}

/// Applies `background` (or clears all backgrounds when `None`) across every non-trashed note
/// and updates `default_note_bg` to match.
#[tauri::command]
pub async fn notes_apply_background_all(
    app: AppHandle,
    state: State<'_, AppState>,
    background: Option<notes::Background>,
    choices: Option<Vec<String>>,
) -> AppResult<usize> {
    let _storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    let ids = {
        let mut conn = state.pool.get()?;
        apply_background_choices_all(&mut conn, background, choices, now_ms())?
    };
    for id in &ids {
        let _ = app.emit("note://changed", serde_json::json!({ "id": id }));
    }
    let _ = app.emit("note://changed", serde_json::json!({ "id": 0 }));
    broadcast_settings(&app);
    Ok(ids.len())
}

/// Applies `color` across every non-trashed note and updates `default_note_color`.
/// Notes a bulk "apply to existing notes" would change (all but the trash), shown in the
/// confirmation before applying (PRD-0.2 D-02/D-03).
#[tauri::command(async)]
pub fn notes_count_active(state: State<'_, AppState>) -> AppResult<i64> {
    notes::count_bulk_targets(&*state.pool.get()?)
}

#[tauri::command]
pub async fn notes_apply_color_all(app: AppHandle, state: State<'_, AppState>, color: String) -> AppResult<usize> {
    let _storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    let ids = {
        let mut conn = state.pool.get()?;
        apply_color_all(&mut conn, &color, now_ms())?
    };
    for id in &ids {
        let _ = app.emit("note://changed", serde_json::json!({ "id": id }));
    }
    let _ = app.emit("note://changed", serde_json::json!({ "id": 0 }));
    broadcast_settings(&app);
    Ok(ids.len())
}

#[cfg(test)]
fn apply_background_all(
    conn: &mut r2d2_sqlite::rusqlite::Connection, background: Option<notes::Background>, at: i64,
) -> AppResult<Vec<i64>> {
    apply_background_choices_all(conn, background, None, at)
}

fn validate_appearance_colors(patch: &AppSettings) -> AppResult<()> {
    if patch.default_note_color.as_ref().is_some_and(|color| !notes::is_note_color(color)) {
        return Err(AppError::Other(t("err.invalidAppearance")));
    }
    if let Some(colors) = &patch.clipboard_colors { colors.validate()?; }
    Ok(())
}

fn validate_clipboard_tab_display_patch(patch: &AppSettings) -> AppResult<()> {
    if let Some(display) = &patch.clipboard_tab_display {
        settings::validate_clipboard_tab_display(display)?;
    }
    Ok(())
}

fn apply_appearance_settings(conn: &r2d2_sqlite::rusqlite::Connection, patch: &AppSettings) -> AppResult<bool> {
    validate_appearance_colors(patch)?;
    validate_clipboard_tab_display_patch(patch)?;
    let opacity = patch.default_note_opacity.map(notes::validate_opacity).transpose()?;
    if let Some(color) = &patch.default_note_color {
        settings::set(conn, settings::DEFAULT_NOTE_COLOR, color)?;
    }
    if let Some(colors) = &patch.clipboard_colors {
        settings::set(conn, settings::CLIPBOARD_COLORS, colors)?;
    }
    if let Some(display) = &patch.clipboard_tab_display {
        settings::set(conn, settings::CLIPBOARD_TAB_DISPLAY, display)?;
    }
    if let Some(transparent) = patch.default_note_transparent {
        settings::set(conn, settings::DEFAULT_NOTE_TRANSPARENT, &transparent)?;
    }
    if let Some(opacity) = opacity {
        settings::set(conn, settings::DEFAULT_NOTE_OPACITY, &opacity)?;
    }
    if let Some(visible) = patch.note_title_always_visible {
        settings::set(conn, settings::NOTE_TITLE_ALWAYS_VISIBLE, &visible)?;
    }
    if let Some(snap) = patch.note_snap {
        settings::set(conn, settings::NOTE_SNAP, &snap)?;
    }
    if let Some(bgs) = &patch.note_backgrounds {
        let cleaned = notes::validate_background_choices(bgs)?;
        settings::set(conn, settings::NOTE_BACKGROUNDS, &cleaned)?;
    }
    if patch.clear_default_note_bg == Some(true) || patch.default_note_bg.as_ref().is_some_and(|b| b.hash.is_empty()) {
        if patch.default_note_bg.as_ref().is_some_and(|b| !b.hash.is_empty())
            || patch.default_note_bg_choices.as_ref().is_some_and(|c| !c.is_empty())
        {
            return Err(AppError::Other(t("err.invalidAppearance")));
        }
        settings::set_default_note_background(conn, None, &[])?;
    } else if patch.default_note_bg.is_some() || patch.default_note_bg_choices.is_some() {
        let previous = settings::default_note_bg(conn)?;
        if patch.default_note_bg.as_ref().is_some_and(|bg| !blob::is_valid_hash(&bg.hash)) {
            return Err(AppError::Other(t("err.invalidAppearance")));
        }
        let choices = match &patch.default_note_bg_choices {
            Some(choices) => notes::validate_background_choices(choices)?,
            None if patch.default_note_bg.as_ref().map(|bg| &bg.hash) == previous.as_ref().map(|bg| &bg.hash) =>
                settings::default_note_bg_choices(conn)?,
            None => patch.default_note_bg.as_ref().map(|bg| vec![bg.hash.clone()]).unwrap_or_default(),
        };
        if choices.is_empty() || patch.default_note_bg.as_ref().is_some_and(|bg| !choices.contains(&bg.hash)) {
            return Err(AppError::Other(t("err.invalidAppearance")));
        }
        settings::set_default_note_background(conn, patch.default_note_bg.as_ref().or(previous.as_ref()), &choices)?;
    }
    let mut icon_changed = false;
    if patch.clear_custom_app_icon == Some(true) || patch.custom_app_icon.as_ref().is_some_and(|h| h.is_empty()) {
        if patch.custom_app_icon.as_ref().is_some_and(|h| !h.is_empty()) {
            return Err(AppError::Other(t("err.invalidAppearance")));
        }
        settings::remove(conn, settings::CUSTOM_APP_ICON)?;
        icon_changed = true;
    } else if let Some(hash) = &patch.custom_app_icon {
        if !blob::is_valid_hash(hash) {
            return Err(AppError::Other(t("err.invalidAppearance")));
        }
        settings::set(conn, settings::CUSTOM_APP_ICON, hash)?;
        icon_changed = true;
    }
    Ok(icon_changed)
}

fn apply_background_choices_all(
    conn: &mut r2d2_sqlite::rusqlite::Connection, background: Option<notes::Background>, choices: Option<Vec<String>>, at: i64,
) -> AppResult<Vec<i64>> {
    if background.as_ref().is_some_and(|b| !blob::is_valid_hash(&b.hash)) {
        return Err(AppError::Other(t("err.invalidAppearance")));
    }
    let background = background.map(|bg| bg.sanitized());
    let choices = notes::validate_background_choices(&choices.unwrap_or_else(|| background.as_ref().map(|bg| vec![bg.hash.clone()]).unwrap_or_default()))?;
    if background.as_ref().is_some_and(|b| !choices.contains(&b.hash)) || (background.is_none() && !choices.is_empty()) {
        return Err(AppError::Other(t("err.invalidAppearance")));
    }
    let tx = conn.transaction()?;
    settings::set_default_note_background(&tx, background.as_ref(), &choices)?;
    let ids = notes::set_background_choices_all(&tx, background.as_ref(), &choices, at)?;
    tx.commit()?;
    Ok(ids)
}

fn apply_color_all(conn: &mut r2d2_sqlite::rusqlite::Connection, color: &str, at: i64) -> AppResult<Vec<i64>> {
    if !notes::is_note_color(color) {
        return Err(AppError::Other(t("err.invalidAppearance")));
    }
    let tx = conn.transaction()?;
    settings::set(&tx, settings::DEFAULT_NOTE_COLOR, &color)?;
    let ids = notes::set_color_all(&tx, color, at)?;
    tx.commit()?;
    Ok(ids)
}

fn apply_transparency_all(conn: &mut r2d2_sqlite::rusqlite::Connection, transparent: bool, at: i64) -> AppResult<Vec<i64>> {
    let tx = conn.transaction()?;
    settings::set(&tx, settings::DEFAULT_NOTE_TRANSPARENT, &transparent)?;
    let ids = notes::set_transparency_all(&tx, transparent, at)?;
    tx.commit()?;
    Ok(ids)
}

fn apply_opacity_all(conn: &mut r2d2_sqlite::rusqlite::Connection, opacity: i64, at: i64) -> AppResult<Vec<i64>> {
    let opacity = notes::validate_opacity(opacity)?;
    let tx = conn.transaction()?;
    settings::set(&tx, settings::DEFAULT_NOTE_OPACITY, &opacity)?;
    settings::set(&tx, settings::DEFAULT_NOTE_TRANSPARENT, &false)?;
    let ids = notes::set_opacity_all(&tx, opacity, at)?;
    tx.commit()?;
    Ok(ids)
}

/// Sets only paper/background-color opacity, preserving note content, image choices and clarity.
#[tauri::command]
pub async fn notes_apply_opacity_all(app: AppHandle, state: State<'_, AppState>, opacity: i64) -> AppResult<usize> {
    let _storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    let ids = apply_opacity_all(&mut *state.pool.get()?, opacity, now_ms())?;
    drop(_storage);
    let mut native_error = None;
    for id in &ids {
        if let Err(error) = stickies::set_surface_transparency(&app, *id, opacity < 100) {
            native_error.get_or_insert(error);
        }
        let _ = app.emit("note://changed", serde_json::json!({ "id": id }));
    }
    let _ = app.emit("note://changed", serde_json::json!({ "id": 0 }));
    broadcast_settings(&app);
    if let Some(error) = native_error { return Err(error); }
    Ok(ids.len())
}

/// Sets the creation default and every non-trashed note's persisted surface mode atomically.
#[tauri::command]
pub async fn notes_apply_transparency_all(app: AppHandle, state: State<'_, AppState>, transparent: bool) -> AppResult<usize> {
    let _storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    let surfaces = {
        let mut conn = state.pool.get()?;
        let ids = apply_transparency_all(&mut conn, transparent, now_ms())?;
        ids.into_iter().map(|id| {
            let note = notes::get(&conn, id)?.ok_or_else(|| AppError::Other(t("err.noteNotFound")))?;
            Ok((id, note.effective_bg_opacity() < 100))
        }).collect::<AppResult<Vec<_>>>()?
    };
    // Native setters can dispatch synchronously to the UI thread.
    drop(_storage);
    let mut native_error = None;
    for (id, transparent_surface) in &surfaces {
        if let Err(error) = stickies::set_surface_transparency(&app, *id, *transparent_surface) {
            native_error.get_or_insert(error);
        }
        let _ = app.emit("note://changed", serde_json::json!({ "id": id }));
    }
    let _ = app.emit("note://changed", serde_json::json!({ "id": 0 }));
    broadcast_settings(&app);
    if let Some(error) = native_error { return Err(error); }
    Ok(surfaces.len())
}

/// Picks an image/ICO file and applies it as the custom app & tray icon.
#[tauri::command]
pub async fn settings_pick_app_icon(app: AppHandle, state: State<'_, AppState>) -> AppResult<Option<AppSettings>> {
    use tauri_plugin_dialog::DialogExt;
    let mut dialog = app
        .dialog()
        .file()
        .set_title(t("dlg.pickAppIcon"))
        .add_filter(t("dlg.imageFilter"), stickies::ICON_EXTS);
    if let Some(w) = app.get_webview_window(crate::panels::SETTINGS) {
        dialog = dialog.set_parent(&w);
    }
    let Some(path) = dialog.blocking_pick_file().and_then(|p| p.into_path().ok()) else { return Ok(None) };
    let _storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    let input = stickies::read_image_file(&path)?;
    let hash = stickies::store_image(&app, &input)?;
    {
        let conn = state.pool.get()?;
        settings::set(&conn, settings::CUSTOM_APP_ICON, &Some(hash))?;
    }
    drop(_storage);
    crate::tray::apply_app_icon(&app);
    let current = read_settings(&app, &state)?;
    let _ = app.emit("settings://changed", &current);
    Ok(Some(current))
}

/// Uses the current clipboard image as the custom app & tray icon.
#[tauri::command]
pub async fn settings_app_icon_from_clipboard(app: AppHandle, state: State<'_, AppState>) -> AppResult<AppSettings> {
    let _storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    let input = stickies::read_clipboard_image()?;
    let hash = stickies::store_image(&app, &input)?;
    {
        let conn = state.pool.get()?;
        settings::set(&conn, settings::CUSTOM_APP_ICON, &Some(hash))?;
    }
    drop(_storage);
    crate::tray::apply_app_icon(&app);
    let current = read_settings(&app, &state)?;
    let _ = app.emit("settings://changed", &current);
    Ok(current)
}

#[tauri::command]
pub fn shortcuts_suspend(app: AppHandle) -> AppResult<()> {
    shortcuts::suspend(&app)
}

#[tauri::command]
pub fn shortcuts_resume(app: AppHandle) -> AppResult<()> {
    shortcuts::resume(&app)
}

#[tauri::command]
pub fn shortcut_reset(app: AppHandle, action: Action) -> AppResult<String> {
    shortcuts::reset(&app, action)
}

// ---- Data (PRD F6-4) ----

#[tauri::command]
pub async fn data_storage_usage(state: State<'_, AppState>) -> AppResult<crate::storage_usage::StorageUsage> {
    // Clone only the trusted profile root. The worker neither opens SQLite nor takes the
    // storage lock, so edits and clipboard capture do not wait for the directory traversal.
    let root = state.paths.root.clone();
    tauri::async_runtime::spawn_blocking(move || crate::storage_usage::scan(&root))
        .await.map_err(|e| AppError::Other(format!("Storage usage scan could not finish: {e}")))?
}

#[tauri::command]
pub fn data_open_folder(app: AppHandle, state: State<'_, AppState>) -> AppResult<()> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_path(crate::paths::external(&state.paths.root).to_string_lossy(), None::<&str>)
        .map_err(|e| AppError::Other(tf("err.openFolder", &[("e", &e)])))
}

/// Fixed official release page; server responses never supply navigation URLs.
pub const OFFICIAL_UPDATE_PAGE: &str = "https://shrimpdev.win/ko/programs/pebblenote/";

/// Opens the fixed official PebbleNote download page in the default browser after an explicit user click.
#[tauri::command]
pub async fn open_update_page(app: AppHandle) -> AppResult<()> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(OFFICIAL_UPDATE_PAGE, None::<&str>)
        .map_err(|e| AppError::Other(tf("err.openLink", &[("e", &e)])))
}

/// Opens the bundled third-party license notices (PRD-0.2 F-02).
#[tauri::command]
pub fn open_licenses(app: AppHandle) -> AppResult<()> {
    use tauri_plugin_opener::OpenerExt;
    let file = app.path().resource_dir()?.join("THIRD-PARTY-NOTICES.txt");
    if !file.is_file() {
        return Err(AppError::Other(t("err.noticesMissing")));
    }
    app.opener()
        .open_path(file.to_string_lossy(), None::<&str>)
        .map_err(|e| AppError::Other(tf("err.openFolder", &[("e", &e)])))
}

/// Opens the log folder for support requests (PRD-0.2 A-08).
#[tauri::command]
pub fn data_open_logs(app: AppHandle, state: State<'_, AppState>) -> AppResult<()> {
    use tauri_plugin_opener::OpenerExt;
    std::fs::create_dir_all(&state.paths.logs)?;
    app.opener()
        .open_path(crate::paths::external(&state.paths.logs).to_string_lossy(), None::<&str>)
        .map_err(|e| AppError::Other(tf("err.openFolder", &[("e", &e)])))
}

/// Copies support information without any clip or note content (PRD-0.2 A-08).
#[tauri::command]
pub async fn diagnostics_copy(app: AppHandle, state: State<'_, AppState>) -> AppResult<()> {
    let text = crate::diagnostics::format(&crate::diagnostics::collect(&app)?);
    writer::write_text(&state, &text)
}

#[tauri::command]
pub async fn data_backup(state: State<'_, AppState>) -> AppResult<String> {
    let _storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    let path = crate::backup::create(&*state.pool.get()?, &state.paths.backups)?;
    Ok(path.display().to_string())
}

#[tauri::command]
pub async fn clips_clear(app: AppHandle, state: State<'_, AppState>, include_pinned: bool) -> AppResult<usize> {
    let storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    let ids = clear_clips(&storage, &state, include_pinned)?;
    let n = ids.len();
    let copies = crate::housekeeping::clear_paste_copies();
    log::info!("clipboard history cleared by user: {n} clips (include_pinned={include_pinned}), {copies} paste copies");
    // Same payload as a regular delete (PRD §8.2), listing every removed clip.
    let _ = app.emit("clip://removed", serde_json::json!({ "ids": ids }));
    spawn_retention(&app);
    Ok(n)
}

/// Deletes the clip rows for "clear all history" and returns their ids. The history epoch
/// moves on in the same critical section, so the ingest worker discards captures that were
/// read before the delete and are still waiting in its queue (`clipboard::HistoryEpoch`).
pub(crate) fn clear_clips(storage: &std::sync::MutexGuard<'_, ()>, state: &AppState, include_pinned: bool) -> AppResult<Vec<i64>> {
    let filter = if include_pinned { "" } else { " WHERE pinned = 0" };
    let mut conn = state.pool.get()?;
    let tx = conn.transaction()?;
    let ids: Vec<i64> = {
        let mut stmt = tx.prepare(&format!("SELECT id FROM clips{filter}"))?;
        stmt.query_map([], |r| r.get(0))?.collect::<Result<_, _>>()?
    };
    tx.execute(&format!("DELETE FROM clips{filter}"), [])?;
    tx.commit()?;
    state.history_epoch.advance(storage);
    // Merge the full-text index so deleted text does not linger in old segments, then
    // fold the WAL back (secure_delete zeroes the freed pages). Best effort.
    let compacted = conn.execute("INSERT INTO clips_fts(clips_fts) VALUES('optimize')", [])
        .and_then(|_| conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(())));
    if let Err(e) = compacted {
        log::warn!("clear history: index compaction skipped: {e}");
    }
    Ok(ids)
}

// ---- Image clip actions (PRD F3-15) ----

fn image_copy_path(paths: &crate::paths::AppPaths, content: &clips::ClipContent) -> AppResult<String> {
    let hash = content.blob_hash.as_deref()
        .filter(|hash| content.kind == "image" && blob::is_valid_hash(hash))
        .ok_or_else(|| AppError::Other(t("err.notImage")))?;
    let store = blob::BlobStore::new(paths);
    // Prefer the preserved animation, not its static PNG compatibility fallback.
    let gif = store.gif(hash);
    let path = match std::fs::metadata(&gif) {
        Ok(meta) if meta.is_file() => gif,
        Ok(_) => return Err(AppError::Other(t("err.noImageData"))),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => store.original(hash),
        Err(error) => return Err(error.into()),
    };
    if !std::fs::metadata(&path)?.is_file() {
        return Err(AppError::Other(t("err.noImageData")));
    }
    let absolute = crate::paths::external(&std::path::absolute(path)?);
    absolute.to_str().map(str::to_owned).ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidData, "Image path is not valid Unicode").into()
    })
}

/// Copies the text Windows OCR reads in an image clip (PRD-0.2 G-01).
#[tauri::command(async)]
pub fn clip_copy_image_text(app: AppHandle, state: State<'_, AppState>, id: i64) -> AppResult<()> {
    let text = crate::ocr::text_for_clip(&app, id)?;
    writer::write_text(&state, &text)?;
    let _ = app.emit("clip://updated", serde_json::json!({ "id": id }));
    Ok(())
}

/// Copies the stored image's existing file path as text, keeping the flyout open.
#[tauri::command]
pub async fn clip_copy_path(app: AppHandle, state: State<'_, AppState>, id: i64) -> AppResult<()> {
    let storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    let content = clips::content(&*state.pool.get()?, id)?
        .ok_or_else(|| AppError::Other(t("err.clipNotFound")))?;
    // Resolve and validate before opening or clearing the system clipboard.
    let path = image_copy_path(&state.paths, &content)?;
    writer::write_text(&state, &path)?;
    clips::mark_used(&*state.pool.get()?, id, now_ms())?;
    drop(storage);
    let _ = app.emit("clip://updated", serde_json::json!({ "id": id }));
    Ok(())
}

fn image_original(state: &AppState, id: i64) -> AppResult<(String, std::path::PathBuf)> {
    let content = clips::content(&*state.pool.get()?, id)?.ok_or_else(|| AppError::Other(t("err.clipNotFound")))?;
    let hash = content
        .blob_hash
        .filter(|h| content.kind == "image" && blob::is_valid_hash(h))
        .ok_or_else(|| AppError::Other(t("err.notImage")))?;
    let path = blob::BlobStore::new(&state.paths).original(&hash);
    if !path.is_file() {
        return Err(AppError::Other(t("err.noImageData")));
    }
    Ok((hash, path))
}

/// Saves an image clip as a PNG file chosen by the user. Returns the saved path, or None if cancelled.
#[tauri::command]
pub async fn clip_save_file(app: AppHandle, state: State<'_, AppState>, id: i64) -> AppResult<Option<String>> {
    use tauri_plugin_dialog::DialogExt;
    let (_, original) = image_original(&state, id)?;
    let mut dialog = app
        .dialog()
        .file()
        .set_title(t("dlg.saveImage"))
        .set_file_name(format!("PebbleNote-{id}.png"))
        .add_filter(t("dlg.pngFilter"), &["png"]);
    if let Some(window) = app.get_webview_window(flyout::LABEL) {
        dialog = dialog.set_parent(&window);
    }
    let picked = dialog.blocking_save_file();
    let Some(target) = picked.and_then(|p| p.into_path().ok()) else { return Ok(None) };
    std::fs::copy(&original, &target)?;
    Ok(Some(target.display().to_string()))
}

/// Pastes an image clip as a file (CF_HDROP) for Explorer, mail attachments and chat uploads.
#[tauri::command]
pub async fn clip_paste_as_file(app: AppHandle, state: State<'_, AppState>, id: i64) -> AppResult<bool> {
    let (hash, original) = image_original(&state, id)?;
    let gif = blob::BlobStore::new(&state.paths).gif(&hash);
    let (source, ext) = if gif.is_file() { (gif, "gif") } else { (original, "png") };
    std::fs::create_dir_all(crate::housekeeping::paste_copy_dir())?;
    let file = crate::housekeeping::paste_copy_path(&hash, ext);
    crate::recovery::atomic_write(&file, &std::fs::read(&source)?)?;
    writer::write_files(&state, &[crate::paths::external(&file).display().to_string()])?;
    clips::mark_used(&*state.pool.get()?, id, now_ms())?;
    let _ = app.emit("clip://updated", serde_json::json!({ "id": id }));
    Ok(flyout::paste_into_previous(&app))
}

/// Opens a link clip in the default browser (context menu "링크 열기").
#[tauri::command]
pub async fn clip_open_link(app: AppHandle, state: State<'_, AppState>, id: i64) -> AppResult<()> {
    use tauri_plugin_opener::OpenerExt;
    let content = clips::content(&*state.pool.get()?, id)?.ok_or_else(|| AppError::Other(t("err.clipNotFound")))?;
    let raw = content.text.unwrap_or_default();
    let url = raw.trim();
    let url = if url.to_ascii_lowercase().starts_with("www.") { format!("https://{url}") } else { url.to_string() };
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err(AppError::Other(t("err.notLink")));
    }
    app.opener().open_url(url, None::<&str>).map_err(|e| AppError::Other(tf("err.openLink", &[("e", &e)])))
}

// ---- Export / import / restore (PRD F7-3, F7-4) ----

/// Today's local date as YYYYMMDD.
/// Exports notes and pinned clips to a zip chosen by the user. None if cancelled.
#[tauri::command]
pub async fn data_export(app: AppHandle, state: State<'_, AppState>) -> AppResult<Option<crate::export::Summary>> {
    use tauri_plugin_dialog::DialogExt;
    let picked = app
        .dialog()
        .file()
        .set_title(t("dlg.export"))
        .set_file_name(format!("{}-{}.zip", t("dlg.exportFile"), crate::backup::local_stamp(false)))
        .add_filter(t("dlg.zipFilter"), &["zip"])
        .blocking_save_file();
    let Some(target) = picked.and_then(|p| p.into_path().ok()) else { return Ok(None) };
    let store = blob::BlobStore::new(&state.paths);
    let version = app.package_info().version.to_string();
    crate::export::export(&state.pool, &store, &target, &version, now_ms()).map(Some)
}

#[tauri::command]
pub async fn data_import(app: AppHandle, state: State<'_, AppState>) -> AppResult<Option<crate::export::Summary>> {
    use tauri_plugin_dialog::DialogExt;
    let picked = app.dialog().file().set_title(t("dlg.import")).add_filter(t("dlg.importFilter"), &["zip"]).blocking_pick_file();
    let Some(source) = picked.and_then(|p| p.into_path().ok()) else { return Ok(None) };
    crate::lifecycle::ensure_available()?;
    let store = blob::BlobStore::new(&state.paths);
    let summary = crate::export::import(&state.pool, &store, &source, now_ms())?;
    let _ = app.emit("note://changed", serde_json::json!({ "id": 0 }));
    let _ = app.emit("clip://added", serde_json::json!({ "id": 0 }));
    Ok(Some(summary))
}

#[tauri::command(async)]
pub fn data_backups(state: State<'_, AppState>) -> AppResult<Vec<crate::backup::BackupInfo>> {
    Ok(crate::backup::list(&state.paths.backups))
}

#[tauri::command(async)]
pub fn data_backup_status(state: State<'_, AppState>) -> AppResult<crate::backup::BackupStatus> {
    Ok(crate::backup::status(&state.paths.backups))
}

/// Restores a backup (by name from the backups folder, or a file the user picks) and restarts.
/// Returns false if the user cancelled the file picker.
#[tauri::command]
pub async fn data_restore(app: AppHandle, state: State<'_, AppState>, name: Option<String>) -> AppResult<bool> {
    use tauri_plugin_dialog::DialogExt;
    // The settings window has already asked about a backup from its list.
    let from_file = name.is_none();
    let source = match name {
        Some(n) => {
            if n.contains(['/', '\\', ':']) || !n.ends_with(".db") {
                return Err(AppError::Other(t("err.badBackupName")));
            }
            state.paths.backups.join(n)
        }
        None => {
            let picked = app.dialog().file().set_title(t("dlg.pickBackup")).add_filter(t("dlg.backupFilter"), &["db"]).blocking_pick_file();
            match picked.and_then(|p| p.into_path().ok()) {
                Some(p) => p,
                None => return Ok(false),
            }
        }
    };
    // Review and stage the same immutable snapshot even if the selected file changes.
    // Named so a startup sweep can recognize it if the restart below skips its cleanup.
    let preview_dir = tempfile::Builder::new().prefix(crate::housekeeping::RESTORE_PREVIEW_PREFIX).tempdir_in(&state.paths.root)?;
    let candidate = preview_dir.path().join(crate::housekeeping::RESTORE_PREVIEW_DB);
    crate::backup::snapshot_validated(&source, &candidate, crate::db::migrations::latest_version())?;
    let missing = crate::backup::missing_images(&candidate, &state.paths)?;
    let question = if missing > 0 {
        Some(tf("dlg.restoreMissing", &[("n", &missing)]))
    } else if from_file {
        Some(tf("dlg.restoreFile", &[("name", &source.file_name().unwrap_or_default().to_string_lossy())]))
    } else {
        None
    };
    if let Some(question) = question
        && !app.dialog().message(question)
            .title(t("app.name")).buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancel).blocking_show()
    {
        return Ok(false);
    }
    let guard = crate::lifecycle::flush_all(&app).await?;
    let was_paused = state.is_capture_paused();
    state.set_capture_paused(true);
    let result = {
        let _storage = crate::storage::lock();
        stage_restore_operation(&state.pool, &state.paths, &candidate, missing)
    };
    if let Err(error) = result {
        state.set_capture_paused(was_paused);
        return Err(error);
    }
    log::info!("restore staged from {}; restarting", source.display());
    std::mem::forget(guard);
    app.restart();
}

/// Validates drafts, prepares the restore candidate in a temp file, archives active drafts
/// with rollback, and promotes `restore-pending.db` only after every stage succeeds.
fn stage_restore_operation(
    pool: &crate::db::Pool,
    paths: &crate::paths::AppPaths,
    candidate: &std::path::Path,
    expected_missing_images: usize,
) -> AppResult<()> {
    if crate::backup::missing_images(candidate, paths)? > expected_missing_images {
        return Err(AppError::Other(t("err.restoreImagesChanged")));
    }
    crate::drafts::validate_before_restore(paths)?;
    let staged = crate::backup::prepare_restore(&*pool.get()?, paths, candidate, crate::db::migrations::latest_version())?;
    let archive = match crate::drafts::archive_before_restore_reversible(paths) {
        Ok(archive) => archive,
        Err(archive_error) => {
            if let Err(discard_error) = staged.discard() {
                return Err(AppError::Other(format!(
                    "{archive_error}; failed to discard temporary staged restore: {discard_error}"
                )));
            }
            return Err(archive_error);
        }
    };
    if let Err(promote_error) = staged.promote() {
        if let Err(rollback_error) = archive.rollback() {
            return Err(AppError::Other(format!(
                "{promote_error}; {rollback_error}"
            )));
        }
        return Err(promote_error);
    }
    if let Err(error) = blob::BlobStore::new(paths).clear_upload_leases() {
        log::warn!("restoration staged but retained image recovery record: {error}");
    }
    Ok(())
}

#[cfg(test)]
mod clear_history_tests {
    use super::*;

    #[test]
    fn clearing_keeps_pinned_clips_on_request_and_always_moves_the_capture_boundary() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = crate::paths::AppPaths::at(tmp.path().join("profile"));
        paths.ensure().unwrap();
        let state = AppState::new(crate::db::open(&paths.db).unwrap(), paths);
        let conn = state.pool.get().unwrap();
        let add = |text: &str| {
            clips::upsert(&conn, &clips::NewClip { text: Some(text), hash: text, at: 1, ..Default::default() }).unwrap().id
        };
        let (pinned, loose) = (add("pinned fixture"), add("loose fixture"));
        clips::set_pinned(&conn, pinned, true).unwrap();

        let storage = crate::storage::lock();
        let mut read_before = state.history_epoch.current();
        assert_eq!(clear_clips(&storage, &state, false).unwrap(), [loose]);
        assert!(!state.history_epoch.is_current(&storage, read_before));
        assert_eq!(clips::count(&conn).unwrap(), 1);
        read_before = state.history_epoch.current();
        assert_eq!(clear_clips(&storage, &state, true).unwrap(), [pinned]);
        assert!(!state.history_epoch.is_current(&storage, read_before));
        // Nothing left to delete: a capture still waiting in the queue is discarded all the same.
        read_before = state.history_epoch.current();
        assert!(clear_clips(&storage, &state, true).unwrap().is_empty());
        assert!(!state.history_epoch.is_current(&storage, read_before));
        assert!(state.history_epoch.is_current(&storage, state.history_epoch.current()));
        assert_eq!(clips::count(&conn).unwrap(), 0);
    }
}

#[cfg(test)]
mod image_path_tests {
    use super::*;

    fn image(hash: &str) -> clips::ClipContent {
        clips::ClipContent { kind: "image".into(), text: None, blob_hash: Some(hash.into()), html: None }
    }

    #[test]
    fn copy_path_preserves_unicode_spaces_and_uses_the_existing_original() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = crate::paths::AppPaths::at(tmp.path().join("한글 이미지 폴더"));
        paths.ensure().unwrap();
        let store = blob::BlobStore::new(&paths);
        let hash = "a".repeat(64);
        store.put_original(&hash, b"stored PNG fixture").unwrap();
        let copied = image_copy_path(&paths, &image(&hash)).unwrap();
        assert_eq!(std::path::PathBuf::from(&copied), store.original(&hash));
        assert!(std::path::Path::new(&copied).is_absolute());
        assert!(copied.contains("한글 이미지 폴더"));
        assert_eq!(std::fs::read(copied).unwrap(), b"stored PNG fixture");
    }

    #[test]
    fn copy_path_prefers_preserved_gif_without_exporting_another_file() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = crate::paths::AppPaths::at(tmp.path().to_path_buf());
        paths.ensure().unwrap();
        let store = blob::BlobStore::new(&paths);
        let hash = "b".repeat(64);
        store.put_original(&hash, b"static fallback fixture").unwrap();
        // This test exercises path selection, not animation decoding.
        std::fs::write(store.gif(&hash), b"preserved GIF fixture").unwrap();
        let copied = image_copy_path(&paths, &image(&hash)).unwrap();
        assert_eq!(std::path::PathBuf::from(&copied), store.gif(&hash));
        assert_eq!(std::fs::read(copied).unwrap(), b"preserved GIF fixture");
        assert_eq!(std::fs::read_dir(store.gif(&hash).parent().unwrap()).unwrap().count(), 2);
    }

    #[test]
    fn copy_path_rejects_nonimages_invalid_hashes_missing_files_and_directories() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = crate::paths::AppPaths::at(tmp.path().to_path_buf());
        paths.ensure().unwrap();
        let hash = "c".repeat(64);
        let store = blob::BlobStore::new(&paths);
        assert!(image_copy_path(&paths, &image(&hash)).is_err());
        assert!(image_copy_path(&paths, &image("../outside")).is_err());
        let mut text = image(&hash);
        text.kind = "text".into();
        store.put_original(&hash, b"stored fixture").unwrap();
        assert!(image_copy_path(&paths, &text).is_err());
        std::fs::create_dir(store.gif(&hash)).unwrap();
        assert!(image_copy_path(&paths, &image(&hash)).is_err());
    }
}

#[cfg(test)]
mod appearance_tests {
    use super::*;
    use r2d2_sqlite::rusqlite::Connection;

    fn database() -> Connection {
        let mut conn = Connection::open_in_memory().unwrap();
        crate::db::migrations::run(&mut conn).unwrap();
        conn
    }

    #[test]
    fn startup_patch_isolated_before_external_effects_and_readonly_fields_are_ignored() {
        let mut patch: AppSettings = serde_json::from_value(serde_json::json!({
            "autostart": true, "autostartError": "fake", "autostartBusy": true, "autostartRevision": 99,
            "excludedApps": ["Stale.exe"]
        })).unwrap();
        assert_eq!(take_autostart_patch(&mut patch).unwrap(), Some(true));
        assert!(
            patch.autostart_error.is_none()
                && patch.autostart_busy.is_none()
                && patch.autostart_revision.is_none()
                && patch.excluded_apps.is_none()
        );
        for value in [
            serde_json::json!({"autostart": true, "theme": "paper"}),
            serde_json::json!({"autostart": true, "clearDefaultNoteBg": true}),
            serde_json::json!({"autostart": false, "clearCustomAppIcon": true}),
        ] {
            let mut patch: AppSettings = serde_json::from_value(value).unwrap();
            assert!(take_autostart_patch(&mut patch).is_err());
        }
        let mut appearance: AppSettings = serde_json::from_value(serde_json::json!({"theme":"paper"})).unwrap();
        assert_eq!(take_autostart_patch(&mut appearance).unwrap(), None);
        assert_eq!(appearance.theme.as_deref(), Some("paper"));
    }

    #[test]
    fn stale_settings_patch_preserves_excluded_apps_and_full_read_returns_them() {
        let dir = tempfile::tempdir().unwrap();
        let paths = crate::paths::AppPaths::at(dir.path().to_path_buf());
        paths.ensure().unwrap();
        let pool = crate::db::open(&paths.db).unwrap();
        let state = AppState::new(pool, paths);

        // Simulate a newly registered exclusion from the flyout.
        let expected_apps = {
            let mut conn = state.pool.get().unwrap();
            let updated = settings::update_excluded_app(&mut conn, "FlyoutAdded.exe", true).unwrap();
            state.set_excluded_apps(updated.clone());
            updated
        };
        assert!(expected_apps.iter().any(|exe| exe == "FlyoutAdded.exe"));

        // An outdated settings_update payload still carries an old excludedApps array alongside other changes.
        let stale_patch: AppSettings = serde_json::from_value(serde_json::json!({
            "excludedApps": ["KeePass.exe"],
            "retentionDays": 7,
            "captureImages": false,
            "theme": "paper",
        }))
        .unwrap();
        assert!(stale_patch.excluded_apps.is_none());

        {
            let mut pooled = state.pool.get().unwrap();
            let tx = pooled.transaction().unwrap();
            apply_settings_patch(&tx, &stale_patch).unwrap();
            tx.commit().unwrap();
        }
        if let Some(on) = stale_patch.capture_images {
            state.set_capture_images(on);
        }

        // Other options were saved, while the newer exclusion survived in both DB and live policy cache.
        let conn = state.pool.get().unwrap();
        assert_eq!(settings::excluded_apps(&conn).unwrap(), expected_apps);
        let source = crate::clipboard::source::SourceApp {
            exe: Some("FlyoutAdded.exe".into()),
            ..Default::default()
        };
        assert_eq!(state.exclusion_skip_reason(&source), Some("excluded_app"));
        assert!(!state.capture_images());

        // Full settings read still serializes excludedApps alongside the updated options.
        let full = read_settings_from_conn(&conn, crate::autostart::Status::default()).unwrap();
        let json = serde_json::to_value(&full).unwrap();
        assert_eq!(json["excludedApps"], serde_json::json!(expected_apps));
        assert_eq!(json["retentionDays"], 7);
        assert_eq!(json["captureImages"], false);
        assert_eq!(json["theme"], "paper");
    }

    fn background(hash: char) -> notes::Background {
        notes::Background { hash: hash.to_string().repeat(64), tint: 64, blur: false, pos: 50 }
    }

    #[test]
    fn note_title_visibility_persists_reloads_and_omitted_patches_preserve_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.sqlite3");
        let mut conn = Connection::open(&path).unwrap();
        crate::db::migrations::run(&mut conn).unwrap();
        assert!(!settings::note_title_always_visible(&conn).unwrap());
        assert!(settings::get::<bool>(&conn, settings::NOTE_TITLE_ALWAYS_VISIBLE).unwrap().is_none());
        for visible in [true, false, true] {
            let patch: AppSettings = serde_json::from_value(serde_json::json!({
                "noteTitleAlwaysVisible": visible,
            })).unwrap();
            let tx = conn.transaction().unwrap();
            apply_appearance_settings(&tx, &patch).unwrap();
            tx.commit().unwrap();
            assert_eq!(settings::note_title_always_visible(&conn).unwrap(), visible);
            assert_eq!(serde_json::to_value(&patch).unwrap()["noteTitleAlwaysVisible"], visible);
        }
        for value in [serde_json::json!({"defaultNoteColor": "blue"}), serde_json::json!({"noteTitleAlwaysVisible": null})] {
            let patch: AppSettings = serde_json::from_value(value).unwrap();
            let tx = conn.transaction().unwrap();
            apply_appearance_settings(&tx, &patch).unwrap();
            tx.commit().unwrap();
            assert!(settings::note_title_always_visible(&conn).unwrap());
        }
        drop(conn);
        let reopened = Connection::open(&path).unwrap();
        assert!(settings::note_title_always_visible(&reopened).unwrap());
        assert_eq!(settings::default_note_color(&reopened).unwrap(), "blue");
    }

    #[test]
    fn note_snap_is_on_by_default_persists_and_omitted_patches_preserve_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.sqlite3");
        let mut conn = Connection::open(&path).unwrap();
        crate::db::migrations::run(&mut conn).unwrap();
        // Existing profiles have no stored value and keep snapping, as before the setting existed.
        assert!(settings::note_snap(&conn).unwrap());
        assert!(settings::get::<bool>(&conn, settings::NOTE_SNAP).unwrap().is_none());
        for snap in [false, true, false] {
            let patch: AppSettings = serde_json::from_value(serde_json::json!({ "noteSnap": snap })).unwrap();
            let tx = conn.transaction().unwrap();
            apply_appearance_settings(&tx, &patch).unwrap();
            tx.commit().unwrap();
            assert_eq!(settings::note_snap(&conn).unwrap(), snap);
        }
        for value in [serde_json::json!({"defaultNoteColor": "blue"}), serde_json::json!({"noteSnap": null})] {
            let patch: AppSettings = serde_json::from_value(value).unwrap();
            let tx = conn.transaction().unwrap();
            apply_appearance_settings(&tx, &patch).unwrap();
            tx.commit().unwrap();
            assert!(!settings::note_snap(&conn).unwrap());
        }
        assert!(serde_json::from_value::<AppSettings>(serde_json::json!({ "noteSnap": "off" })).is_err());
        drop(conn);
        let reopened = Connection::open(&path).unwrap();
        assert!(!settings::note_snap(&reopened).unwrap());
    }

    #[test]
    fn note_title_visibility_rejects_non_boolean_and_failed_write_rolls_back_patch() {
        let mut conn = database();
        settings::set(&conn, settings::NOTE_TITLE_ALWAYS_VISIBLE, &false).unwrap();
        settings::set(&conn, settings::DEFAULT_NOTE_COLOR, &"pink").unwrap();
        for invalid in [serde_json::json!("true"), serde_json::json!(1), serde_json::json!([]), serde_json::json!({})] {
            assert!(serde_json::from_value::<AppSettings>(serde_json::json!({
                "noteTitleAlwaysVisible": invalid, "defaultNoteColor": "blue",
            })).is_err());
        }
        let patch: AppSettings = serde_json::from_value(serde_json::json!({
            "noteTitleAlwaysVisible": true, "defaultNoteColor": "blue",
        })).unwrap();
        conn.execute_batch("CREATE TRIGGER reject_title_visibility BEFORE UPDATE ON settings
            WHEN NEW.key='note_title_always_visible'
            BEGIN SELECT RAISE(ABORT, 'synthetic title visibility write failure'); END;").unwrap();
        let tx = conn.transaction().unwrap();
        assert!(apply_appearance_settings(&tx, &patch).is_err());
        drop(tx);
        assert!(!settings::note_title_always_visible(&conn).unwrap());
        assert_eq!(settings::default_note_color(&conn).unwrap(), "pink");
        conn.execute_batch("DROP TRIGGER reject_title_visibility").unwrap();
        let tx = conn.transaction().unwrap();
        apply_appearance_settings(&tx, &patch).unwrap();
        tx.commit().unwrap();
        assert!(settings::note_title_always_visible(&conn).unwrap());
        assert_eq!(settings::default_note_color(&conn).unwrap(), "blue");
    }

    #[test]
    fn clipboard_tab_display_persists_and_preserves_custom_colors() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.sqlite3");
        let mut conn = Connection::open(&path).unwrap();
        crate::db::migrations::run(&mut conn).unwrap();
        assert_eq!(settings::clipboard_tab_display(&conn).unwrap(), "text");
        let colors = settings::ClipboardColors {
            background: Some("#123456".into()), text: Some("#abcdef".into()), accent: None,
        };
        settings::set(&conn, settings::CLIPBOARD_COLORS, &colors).unwrap();
        for display in ["icon", "text", "icon"] {
            let patch: AppSettings = serde_json::from_value(serde_json::json!({
                "clipboardTabDisplay": display,
            })).unwrap();
            validate_clipboard_tab_display_patch(&patch).unwrap();
            let tx = conn.transaction().unwrap();
            apply_appearance_settings(&tx, &patch).unwrap();
            tx.commit().unwrap();
            assert_eq!(settings::clipboard_tab_display(&conn).unwrap(), display);
            assert_eq!(settings::clipboard_colors(&conn).unwrap(), colors);
            assert_eq!(serde_json::to_value(&patch).unwrap()["clipboardTabDisplay"], display);
        }
        // An unrelated partial patch must not reset the selected display mode.
        apply_appearance_settings(&conn, &AppSettings { default_note_color: Some("blue".into()), ..Default::default() }).unwrap();
        drop(conn);
        let reopened = Connection::open(&path).unwrap();
        assert_eq!(settings::clipboard_tab_display(&reopened).unwrap(), "icon");
        assert_eq!(settings::clipboard_colors(&reopened).unwrap(), colors);
    }

    #[test]
    fn clipboard_tab_display_invalid_or_failed_write_keeps_the_settings_patch_atomic() {
        let mut conn = database();
        let colors = settings::ClipboardColors { background: Some("#123456".into()), ..Default::default() };
        settings::set(&conn, settings::CLIPBOARD_COLORS, &colors).unwrap();
        settings::set(&conn, settings::CLIPBOARD_TAB_DISPLAY, &"text").unwrap();
        for invalid in ["", "icons", "Text", " text", "text ", "name"] {
            let patch = AppSettings {
                clipboard_tab_display: Some(invalid.into()), default_note_color: Some("blue".into()),
                clipboard_colors: Some(settings::ClipboardColors::default()), ..Default::default()
            };
            assert!(validate_clipboard_tab_display_patch(&patch).is_err());
            // Validation precedes every appearance write, including custom colors.
            assert!(apply_appearance_settings(&conn, &patch).is_err());
            assert_eq!(settings::clipboard_tab_display(&conn).unwrap(), "text");
            assert_eq!(settings::default_note_color(&conn).unwrap(), "yellow");
            assert_eq!(settings::clipboard_colors(&conn).unwrap(), colors);
        }
        conn.execute_batch("CREATE TRIGGER reject_tab_display BEFORE UPDATE ON settings WHEN NEW.key='clipboard_tab_display'
            BEGIN SELECT RAISE(ABORT, 'synthetic tab display write failure'); END;").unwrap();
        let patch = AppSettings {
            clipboard_tab_display: Some("icon".into()), default_note_color: Some("blue".into()),
            clipboard_colors: Some(settings::ClipboardColors::default()), ..Default::default()
        };
        let tx = conn.transaction().unwrap();
        assert!(apply_appearance_settings(&tx, &patch).is_err());
        drop(tx);
        assert_eq!(settings::clipboard_tab_display(&conn).unwrap(), "text");
        assert_eq!(settings::default_note_color(&conn).unwrap(), "yellow");
        assert_eq!(settings::clipboard_colors(&conn).unwrap(), colors);
        conn.execute_batch("DROP TRIGGER reject_tab_display").unwrap();
        let tx = conn.transaction().unwrap();
        apply_appearance_settings(&tx, &patch).unwrap();
        tx.commit().unwrap();
        assert_eq!(settings::clipboard_tab_display(&conn).unwrap(), "icon");
    }

    #[test]
    fn custom_colors_cover_defaults_bulk_and_clipboard_theme_reset() {
        let mut conn = database();
        let original = notes::create(&conn, &notes::NewNote::default()).unwrap();
        let colors: settings::ClipboardColors = serde_json::from_value(serde_json::json!({
            "background": "#123456", "text": "#fEfEfE", "accent": "#aBcDef"
        })).unwrap();
        apply_appearance_settings(&conn, &AppSettings {
            default_note_color: Some("#135aCE".into()), clipboard_colors: Some(colors.clone()), ..Default::default()
        }).unwrap();
        assert_eq!(settings::default_note_color(&conn).unwrap(), "#135aCE");
        assert_eq!(notes::get(&conn, original.id).unwrap().unwrap().color, "yellow");
        assert_eq!(settings::clipboard_colors(&conn).unwrap(), colors);
        let default_color = settings::default_note_color(&conn).unwrap();
        assert_eq!(notes::create(&conn, &notes::NewNote { color: Some(&default_color), ..Default::default() }).unwrap().color, default_color);
        apply_color_all(&mut conn, "#0F1e2D", 2).unwrap();
        assert_eq!(settings::default_note_color(&conn).unwrap(), "#0F1e2D");
        assert_eq!(notes::get(&conn, original.id).unwrap().unwrap().color, "#0F1e2D");
        let reset: AppSettings = serde_json::from_value(serde_json::json!({"clipboardColors": {}})).unwrap();
        apply_appearance_settings(&conn, &reset).unwrap();
        assert_eq!(settings::clipboard_colors(&conn).unwrap(), settings::ClipboardColors::default());
    }

    #[test]
    fn invalid_clipboard_color_or_write_rolls_back_the_whole_settings_patch() {
        let mut conn = database();
        settings::set(&conn, settings::RETENTION_DAYS, &7).unwrap();
        settings::set(&conn, settings::DEFAULT_NOTE_COLOR, &"pink").unwrap();
        for field in ["background", "text", "accent"] {
            for invalid in ["yellow", "#123", "#12345678", "#GGGGGG", "var(--text)", " #123456"] {
                let patch: AppSettings = serde_json::from_value(serde_json::json!({
                    "defaultNoteColor": "#123456", "clipboardColors": {field: invalid}
                })).unwrap();
                assert!(validate_appearance_colors(&patch).is_err());
                let tx = conn.transaction().unwrap();
                settings::set(&tx, settings::RETENTION_DAYS, &99).unwrap();
                assert!(apply_appearance_settings(&tx, &patch).is_err());
                drop(tx);
                assert_eq!(settings::get::<u32>(&conn, settings::RETENTION_DAYS).unwrap(), Some(7));
                assert_eq!(settings::default_note_color(&conn).unwrap(), "pink");
                assert_eq!(settings::clipboard_colors(&conn).unwrap(), settings::ClipboardColors::default());
            }
        }
        conn.execute_batch("CREATE TRIGGER reject_colors BEFORE INSERT ON settings WHEN NEW.key='clipboard_colors'
            BEGIN SELECT RAISE(ABORT, 'synthetic color write failure'); END;").unwrap();
        let patch = AppSettings {
            default_note_color: Some("#123456".into()),
            clipboard_colors: Some(settings::ClipboardColors { background: Some("#ffffff".into()), ..Default::default() }),
            ..Default::default()
        };
        let tx = conn.transaction().unwrap();
        assert!(apply_appearance_settings(&tx, &patch).is_err());
        drop(tx);
        assert_eq!(settings::default_note_color(&conn).unwrap(), "pink");
        assert_eq!(settings::clipboard_colors(&conn).unwrap(), settings::ClipboardColors::default());
        conn.execute_batch("DROP TRIGGER reject_colors").unwrap();
        let tx = conn.transaction().unwrap();
        apply_appearance_settings(&tx, &patch).unwrap();
        tx.commit().unwrap();
        assert_eq!(settings::default_note_color(&conn).unwrap(), "#123456");
    }

    #[test]
    fn invalid_bulk_appearance_never_clears_existing_backgrounds() {
        let mut conn = database();
        let note = notes::create(&conn, &notes::NewNote::default()).unwrap();
        let bg = background('a');
        apply_background_all(&mut conn, Some(bg.clone()), 1).unwrap();
        let mut invalid = bg.clone();
        invalid.hash = "../invalid".into();
        assert!(apply_background_all(&mut conn, Some(invalid), 2).is_err());
        assert!(apply_background_choices_all(&mut conn, Some(bg.clone()), Some(Vec::new()), 2).is_err());
        assert!(apply_background_choices_all(&mut conn, None, Some(vec![background('b').hash]), 2).is_err());
        assert!(apply_background_choices_all(&mut conn, Some(bg.clone()), Some(vec![background('b').hash]), 2).is_err());
        assert!(apply_color_all(&mut conn, "invalid", 2).is_err());
        assert_eq!(notes::get(&conn, note.id).unwrap().unwrap().bg_hash, Some(bg.hash.clone()));
        assert_eq!(settings::default_note_bg(&conn).unwrap(), Some(bg));
    }

    #[test]
    fn appearance_settings_reject_contradictory_background_pools_and_invalid_icons() {
        let conn = database();
        let a = background('a');
        let b = background('b');
        apply_appearance_settings(&conn, &AppSettings {
            default_note_color: Some(notes::COLORS[1].into()),
            default_note_bg: Some(a.clone()),
            default_note_bg_choices: Some(vec![a.hash.clone(), b.hash.clone()]),
            note_backgrounds: Some(vec![b.hash.clone()]),
            custom_app_icon: Some(a.hash.clone()),
            ..Default::default()
        }).unwrap();
        assert_eq!(settings::default_note_color(&conn).unwrap(), notes::COLORS[1]);
        assert_eq!(settings::default_note_bg(&conn).unwrap(), Some(a.clone()));
        assert_eq!(settings::default_note_bg_choices(&conn).unwrap(), vec![a.hash.clone(), b.hash.clone()]);
        assert_eq!(settings::note_backgrounds(&conn).unwrap(), vec![a.hash.clone(), b.hash.clone()]);
        assert_eq!(settings::custom_app_icon(&conn).unwrap(), Some(a.hash.clone()));

        for bad in [
            AppSettings { default_note_color: Some("invalid".into()), ..Default::default() },
            AppSettings { default_note_bg: Some(a.clone()), default_note_bg_choices: Some(Vec::new()), ..Default::default() },
            AppSettings { default_note_bg_choices: Some(Vec::new()), ..Default::default() },
            AppSettings { default_note_bg: Some(a.clone()), default_note_bg_choices: Some(vec![b.hash.clone()]), ..Default::default() },
            AppSettings { clear_default_note_bg: Some(true), default_note_bg: Some(a.clone()), ..Default::default() },
            AppSettings { clear_default_note_bg: Some(true), default_note_bg_choices: Some(vec![a.hash.clone()]), ..Default::default() },
            AppSettings { note_backgrounds: Some(vec!["../invalid".into()]), ..Default::default() },
            AppSettings { clear_custom_app_icon: Some(true), custom_app_icon: Some(a.hash.clone()), ..Default::default() },
            AppSettings { custom_app_icon: Some("../invalid".into()), ..Default::default() },
        ] {
            assert!(apply_appearance_settings(&conn, &bad).is_err());
            assert_eq!(settings::default_note_color(&conn).unwrap(), notes::COLORS[1]);
            assert_eq!(settings::default_note_bg(&conn).unwrap(), Some(a.clone()));
            assert_eq!(settings::default_note_bg_choices(&conn).unwrap(), vec![a.hash.clone(), b.hash.clone()]);
            assert_eq!(settings::note_backgrounds(&conn).unwrap(), vec![a.hash.clone(), b.hash.clone()]);
            assert_eq!(settings::custom_app_icon(&conn).unwrap(), Some(a.hash.clone()));
        }
    }

    #[test]
    fn failed_bulk_background_rolls_back_defaults_and_gallery() {
        let mut conn = database();
        let note = notes::create(&conn, &notes::NewNote::default()).unwrap();
        let original = background('a');
        apply_background_all(&mut conn, Some(original.clone()), 1).unwrap();
        conn.execute_batch("CREATE TRIGGER fail_background BEFORE UPDATE OF bg_hash ON notes BEGIN SELECT RAISE(ABORT, 'injected appearance failure'); END;").unwrap();
        assert!(apply_background_all(&mut conn, Some(background('b')), 2).is_err());
        assert_eq!(settings::default_note_bg(&conn).unwrap(), Some(original.clone()));
        assert_eq!(settings::note_backgrounds(&conn).unwrap(), vec![original.hash.clone()]);
        assert_eq!(notes::get(&conn, note.id).unwrap().unwrap().bg_hash, Some(original.hash));
    }

    #[test]
    fn bulk_random_choices_preserve_pool_skip_trash_and_roll_back_as_one_transaction() {
        let mut conn = database();
        let choices = vec![background('a').hash, background('b').hash, background('c').hash];
        let mut ids = Vec::new();
        for _ in 0..8 { ids.push(notes::create(&conn, &notes::NewNote::default()).unwrap().id); }
        let trashed = notes::create(&conn, &notes::NewNote::default()).unwrap();
        notes::trash(&conn, trashed.id, 1).unwrap();
        let changed_ids = apply_background_choices_all(&mut conn, Some(background('a')), Some(choices.clone()), 2).unwrap();
        assert_eq!(changed_ids.into_iter().collect::<std::collections::BTreeSet<_>>(), ids.iter().copied().collect());
        let before: Vec<_> = ids.iter().map(|id| {
            let n = notes::get(&conn, *id).unwrap().unwrap();
            assert_eq!(n.bg_choices, choices);
            assert!(choices.contains(n.bg_hash.as_ref().unwrap()));
            n.bg_hash
        }).collect();
        assert!(notes::get(&conn, trashed.id).unwrap().unwrap().bg_choices.is_empty());
        assert_eq!(settings::default_note_bg_choices(&conn).unwrap(), choices);
        conn.execute_batch(&format!("CREATE TRIGGER fail_later_note BEFORE UPDATE OF bg_hash ON notes WHEN old.id = {} BEGIN SELECT RAISE(ABORT, 'injected later failure'); END;", ids[3])).unwrap();
        let changed = vec![background('d').hash, background('e').hash];
        assert!(apply_background_choices_all(&mut conn, Some(background('d')), Some(changed), 3).is_err());
        assert_eq!(settings::default_note_bg_choices(&conn).unwrap(), choices);
        for (index, id) in ids.iter().enumerate() {
            let n = notes::get(&conn, *id).unwrap().unwrap();
            assert_eq!(n.bg_hash, before[index]);
            assert_eq!(n.bg_choices, choices);
        }
        assert!(!settings::note_backgrounds(&conn).unwrap().contains(&background('d').hash));
    }

    #[test]
    fn opacity_defaults_validate_before_mutation_and_do_not_change_existing_notes() {
        let conn = database();
        let existing = notes::create(&conn, &notes::NewNote::default()).unwrap();
        assert_eq!(settings::default_note_opacity(&conn).unwrap(), 100);
        apply_appearance_settings(&conn, &AppSettings {
            default_note_opacity: Some(37), default_note_transparent: Some(false), ..Default::default()
        }).unwrap();
        assert_eq!(settings::default_note_opacity(&conn).unwrap(), 37);
        assert_eq!(notes::get(&conn, existing.id).unwrap().unwrap().bg_opacity, 100);
        for invalid in [-1, 101, i64::MAX] {
            assert!(apply_appearance_settings(&conn, &AppSettings {
                default_note_opacity: Some(invalid), default_note_transparent: Some(true),
                default_note_color: Some("blue".into()), ..Default::default()
            }).is_err());
            assert_eq!(settings::default_note_opacity(&conn).unwrap(), 37);
            assert!(!settings::default_note_transparent(&conn).unwrap());
            assert_eq!(settings::default_note_color(&conn).unwrap(), "yellow");
        }
        settings::set(&conn, settings::DEFAULT_NOTE_OPACITY, &101).unwrap();
        assert!(settings::default_note_opacity(&conn).is_err());
    }

    #[test]
    fn bulk_opacity_preserves_payload_skips_trash_and_rolls_back_on_failure() {
        let mut conn = database();
        let note = notes::create(&conn, &notes::NewNote {
            title: "keep title", content_text: "keep body", bg_transparent: true, bg_opacity: Some(37), ..Default::default()
        }).unwrap();
        let later = notes::create(&conn, &notes::NewNote { bg_transparent: true, ..Default::default() }).unwrap();
        let trash = notes::create(&conn, &notes::NewNote { bg_opacity: Some(72), bg_transparent: true, ..Default::default() }).unwrap();
        notes::trash(&conn, trash.id, 1).unwrap();
        let bg = background('a');
        notes::set_background(&conn, note.id, Some(&bg)).unwrap();
        for opacity in [0, 50, 100] {
            let ids = apply_opacity_all(&mut conn, opacity, 2).unwrap();
            assert_eq!(ids.into_iter().collect::<std::collections::BTreeSet<_>>(), [note.id, later.id].into_iter().collect());
            assert_eq!(settings::default_note_opacity(&conn).unwrap(), opacity as u8);
            assert!(!settings::default_note_transparent(&conn).unwrap());
            let current = notes::get(&conn, note.id).unwrap().unwrap();
            assert_eq!((current.bg_opacity, current.bg_transparent), (opacity as u8, false));
            assert_eq!((current.title.as_str(), current.content_text.as_str(), current.doc.as_str()), ("keep title", "keep body", notes::EMPTY_DOC));
            assert_eq!(current.background(), Some(bg.clone()));
            assert_eq!(current.bg_choices, vec![bg.hash.clone()]);
            let unchanged = notes::get(&conn, trash.id).unwrap().unwrap();
            assert_eq!((unchanged.bg_opacity, unchanged.bg_transparent, unchanged.updated_at), (72, true, trash.updated_at));
        }
        apply_transparency_all(&mut conn, true, 3).unwrap();
        conn.execute_batch(&format!(
            "CREATE TRIGGER fail_later_opacity BEFORE UPDATE OF bg_opacity ON notes WHEN old.id={}
             BEGIN SELECT RAISE(ABORT,'injected later opacity failure'); END;", later.id
        )).unwrap();
        assert!(apply_opacity_all(&mut conn, 25, 4).is_err());
        assert_eq!(settings::default_note_opacity(&conn).unwrap(), 100);
        assert!(settings::default_note_transparent(&conn).unwrap());
        for id in [note.id, later.id] {
            let current = notes::get(&conn, id).unwrap().unwrap();
            assert_eq!((current.bg_opacity, current.bg_transparent, current.updated_at), (100, true, 3));
        }
        assert!(apply_opacity_all(&mut conn, -1, 5).is_err());
        assert!(apply_opacity_all(&mut conn, 101, 5).is_err());
    }

    #[test]
    fn failed_bulk_transparency_rolls_back_creation_default() {
        let mut conn = database();
        let note = notes::create(&conn, &notes::NewNote::default()).unwrap();
        conn.execute_batch("CREATE TRIGGER fail_transparency BEFORE UPDATE OF bg_transparent ON notes BEGIN SELECT RAISE(ABORT, 'injected transparency failure'); END;").unwrap();
        assert!(apply_transparency_all(&mut conn, true, 1).is_err());
        assert!(!settings::default_note_transparent(&conn).unwrap());
        assert!(!notes::get(&conn, note.id).unwrap().unwrap().bg_transparent);
    }

    #[test]
    fn bulk_appearance_preserves_body_and_skips_trash() {
        let mut conn = database();
        let doc = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"draft body"}]}]}"#;
        let note = notes::create(&conn, &notes::NewNote { title: "title", doc: Some(doc), content_text: "draft body", ..Default::default() }).unwrap();
        let trashed = notes::create(&conn, &notes::NewNote::default()).unwrap();
        notes::trash(&conn, trashed.id, 1).unwrap();
        assert_eq!(apply_background_all(&mut conn, Some(background('a')), 2).unwrap(), vec![note.id]);
        assert_eq!(apply_color_all(&mut conn, notes::COLORS[1], 3).unwrap(), vec![note.id]);
        assert_eq!(apply_transparency_all(&mut conn, true, 4).unwrap(), vec![note.id]);
        let current = notes::get(&conn, note.id).unwrap().unwrap();
        assert_eq!(current.doc, doc);
        assert_eq!(current.content_text, "draft body");
        assert_eq!(current.title, "title");
        assert_eq!(current.visible, note.visible);
        assert!(current.bg_transparent);
        let trash = notes::get(&conn, trashed.id).unwrap().unwrap();
        assert!(trash.bg_hash.is_none());
        assert!(!trash.bg_transparent);
        assert_eq!(trash.color, trashed.color);
        assert!(settings::default_note_transparent(&conn).unwrap());
    }

    #[test]
    fn locked_notes_keep_their_appearance_through_every_bulk_change() {
        let mut conn = database();
        let own = background('b');
        let locked = notes::create(&conn, &notes::NewNote { color: Some(notes::COLORS[2]), bg_opacity: Some(37), at: 1, ..Default::default() }).unwrap();
        notes::set_background(&conn, locked.id, Some(&own)).unwrap();
        let open = notes::create(&conn, &notes::NewNote { at: 1, ..Default::default() }).unwrap();
        notes::patch(&conn, locked.id, &notes::Patch { bg_locked: Some(true), ..Default::default() }, 9).unwrap();
        let before = notes::get(&conn, locked.id).unwrap().unwrap();
        assert!(before.bg_locked);
        assert_eq!(before.updated_at, 1, "locking is not an edit");
        assert_eq!(notes::count_bulk_targets(&conn).unwrap(), 1);

        assert_eq!(apply_background_all(&mut conn, Some(background('a')), 2).unwrap(), vec![open.id]);
        assert_eq!(apply_color_all(&mut conn, notes::COLORS[1], 3).unwrap(), vec![open.id]);
        assert_eq!(apply_opacity_all(&mut conn, 80, 4).unwrap(), vec![open.id]);
        assert_eq!(apply_transparency_all(&mut conn, true, 5).unwrap(), vec![open.id]);
        assert_eq!(apply_background_all(&mut conn, None, 6).unwrap(), vec![open.id]);

        let kept = notes::get(&conn, locked.id).unwrap().unwrap();
        assert_eq!(kept.background(), Some(own.clone()));
        assert_eq!(kept.bg_choices, vec![own.hash.clone()]);
        assert_eq!((kept.color.as_str(), kept.bg_opacity, kept.bg_transparent, kept.updated_at), (notes::COLORS[2], 37, false, 1));
        let changed = notes::get(&conn, open.id).unwrap().unwrap();
        assert_eq!((changed.color.as_str(), changed.bg_opacity, changed.bg_transparent), (notes::COLORS[1], 80, true));
        assert!(changed.bg_hash.is_none());

        // The note itself can still be changed, and unlocking rejoins bulk changes.
        notes::patch(&conn, locked.id, &notes::Patch { bg_opacity: Some(55), bg_locked: Some(false), ..Default::default() }, 7).unwrap();
        assert_eq!(notes::get(&conn, locked.id).unwrap().unwrap().bg_opacity, 55);
        assert_eq!(apply_color_all(&mut conn, notes::COLORS[3], 8).unwrap().len(), 2);
    }

    #[test]
    fn the_edit_lock_is_stored_without_counting_as_an_edit() {
        let conn = database();
        let note = notes::create(&conn, &notes::NewNote { title: "kept", at: 1, ..Default::default() }).unwrap();
        assert!(!note.edit_locked);
        for locked in [true, false] {
            notes::patch(&conn, note.id, &notes::Patch { edit_locked: Some(locked), ..Default::default() }, 9).unwrap();
            let stored = notes::get(&conn, note.id).unwrap().unwrap();
            assert_eq!((stored.edit_locked, stored.bg_locked, stored.updated_at, stored.title.as_str()), (locked, false, 1, "kept"));
        }
        // A change that says nothing about the lock leaves it alone.
        notes::patch(&conn, note.id, &notes::Patch { edit_locked: Some(true), ..Default::default() }, 9).unwrap();
        notes::patch(&conn, note.id, &notes::Patch { bg_opacity: Some(40), ..Default::default() }, 10).unwrap();
        assert!(notes::get(&conn, note.id).unwrap().unwrap().edit_locked);
    }
}

#[cfg(test)]
mod recovery_regression_tests {
    use super::*;

    fn synthetic_draft(text: &str, at: i64) -> crate::drafts::Draft {
        crate::drafts::Draft {
            version: 1,
            title: "합성 복구 메모".into(),
            doc: serde_json::json!({
                "type": "doc",
                "content": [{ "type": "paragraph", "content": [{ "type": "text", "text": text }] }]
            }).to_string(),
            text: text.into(),
            markdown: text.into(),
            blobs: vec![],
            at,
        }
    }

    #[test]
    fn failed_restore_staging_preserves_drafts_watermarks_and_local_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let paths = crate::paths::AppPaths::at(dir.path().join("profile"));
        paths.ensure().unwrap();
        let pool = crate::db::open(&paths.db).unwrap();
        let conn = pool.get().unwrap();
        let note = notes::create(&conn, &notes::NewNote { title: "원본 메모", at: 10, ..Default::default() }).unwrap();
        let backup = crate::backup::create(&conn, &paths.backups).unwrap();

        let saved = synthetic_draft("이미 저장된 내용", 100);
        crate::drafts::open(&paths, &note, "sess-1").unwrap();
        crate::drafts::put(&paths, &note, "sess-1".into(), 1, saved.clone()).unwrap();
        let saved_content = notes::Content { doc: &saved.doc, text: &saved.text, markdown: &saved.markdown, blobs: &saved.blobs };
        crate::drafts::clear_saved(&paths, note.id, &saved.title, &saved_content).unwrap();
        let pending = synthetic_draft("미저장 편집본", 200);
        crate::drafts::put(&paths, &note, "sess-1".into(), 2, pending.clone()).unwrap();

        // Hold an open read transaction on a separate connection so WAL checkpoint is busy and stage_restore fails.
        let reader = r2d2_sqlite::rusqlite::Connection::open(&paths.db).unwrap();
        reader.execute_batch("BEGIN DEFERRED; SELECT count(*) FROM notes;").unwrap();
        let err = stage_restore_operation(&pool, &paths, &backup, 0);
        assert!(err.is_err(), "busy WAL checkpoint must fail restore staging");
        reader.execute_batch("ROLLBACK;").unwrap();
        drop(reader);

        assert!(!paths.root.join("restore-pending.db").exists());
        assert!(!paths.root.join("draft-local-invalidated").exists(), "failed restore must not permanently disable local draft recovery");
        let reopened = crate::drafts::open(&paths, &note, "sess-2").unwrap();
        assert_eq!(reopened.local_after, Some(100), "commit watermark must survive a failed restore");
        assert_eq!(reopened.checkpoint.unwrap().draft.text, "미저장 편집본", "active draft must remain intact");

        // Once the database is idle, staging succeeds and archives previous drafts cleanly.
        stage_restore_operation(&pool, &paths, &backup, 0).unwrap();
        assert!(paths.root.join("restore-pending.db").exists());
        assert!(paths.root.join("draft-local-invalidated").exists());
        let after = crate::drafts::open(&paths, &note, "sess-3").unwrap();
        assert!(after.checkpoint.is_none());
        assert_eq!(after.local_after, None);
    }

    #[test]
    fn save_after_failed_checkpoint_advances_commit_watermark_for_restart_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let paths = crate::paths::AppPaths::at(dir.path().join("profile"));
        paths.ensure().unwrap();
        let pool = crate::db::open(&paths.db).unwrap();
        let mut conn = pool.get().unwrap();
        let note = notes::create(&conn, &notes::NewNote { title: "제목1", at: 10, ..Default::default() }).unwrap();

        let v1 = synthetic_draft("첫 번째 저장", 100);
        crate::drafts::open(&paths, &note, "live-session").unwrap();
        crate::drafts::put(&paths, &note, "live-session".into(), 1, v1.clone()).unwrap();
        let v1_content = notes::Content { doc: &v1.doc, text: &v1.text, markdown: &v1.markdown, blobs: &v1.blobs };
        commit_note_save(&mut conn, &paths, note.id, &v1.title, &v1_content, false, "live-session", true, Some(v1.at), 110).unwrap();
        assert_eq!(crate::drafts::open(&paths, &note, "live-session").unwrap().local_after, Some(100));

        // Second edit's native checkpoint failed, so DB save proceeds with checkpoint_failed = true.
        let v2 = synthetic_draft("체크포인트 실패 후 저장됨", 250);
        let v2_content = notes::Content { doc: &v2.doc, text: &v2.text, markdown: &v2.markdown, blobs: &v2.blobs };
        commit_note_save(&mut conn, &paths, note.id, &v2.title, &v2_content, true, "live-session", true, Some(v2.at), 260).unwrap();

        // Simulate restart where browser localStorage did not flush removeItem for v2 (at=250).
        let recovered = crate::drafts::open(&paths, &note, "restarted-session").unwrap();
        assert!(recovered.checkpoint.is_none());
        assert_eq!(recovered.local_after, Some(250), "watermark must advance to prevent resurrecting already-saved v2");
        assert_eq!(notes::get(&conn, note.id).unwrap().unwrap().content_text, "체크포인트 실패 후 저장됨");
    }

    #[test]
    fn failed_archive_during_restore_staging_preserves_drafts_and_never_leaves_pending_restore() {
        let dir = tempfile::tempdir().unwrap();
        let paths = crate::paths::AppPaths::at(dir.path().join("profile"));
        paths.ensure().unwrap();
        let pool = crate::db::open(&paths.db).unwrap();
        let conn = pool.get().unwrap();
        let note = notes::create(&conn, &notes::NewNote { title: "원본 메모", at: 10, ..Default::default() }).unwrap();
        let backup = crate::backup::create(&conn, &paths.backups).unwrap();

        let saved = synthetic_draft("이미 저장됨", 100);
        crate::drafts::open(&paths, &note, "sess-1").unwrap();
        crate::drafts::put(&paths, &note, "sess-1".into(), 1, saved.clone()).unwrap();
        let saved_content = notes::Content { doc: &saved.doc, text: &saved.text, markdown: &saved.markdown, blobs: &saved.blobs };
        crate::drafts::clear_saved(&paths, note.id, &saved.title, &saved_content).unwrap();
        let pending_draft = synthetic_draft("미저장 초안", 200);
        crate::drafts::put(&paths, &note, "sess-1".into(), 2, pending_draft).unwrap();

        // Block draft-recovery creation with a regular file so archive_before_restore fails.
        std::fs::write(paths.root.join("draft-recovery"), b"blocking file").unwrap();
        assert!(stage_restore_operation(&pool, &paths, &backup, 0).is_err());
        std::fs::remove_file(paths.root.join("draft-recovery")).unwrap();

        assert!(!paths.root.join("restore-pending.db").exists(), "cancelled restore must not leave restore-pending.db");
        assert!(!paths.root.join("draft-local-invalidated").exists(), "failed archive must not leave draft-local-invalidated");
        let reopened = crate::drafts::open(&paths, &note, "sess-2").unwrap();
        assert_eq!(reopened.local_after, Some(100));
        assert_eq!(reopened.checkpoint.unwrap().draft.text, "미저장 초안");
    }

    #[cfg(windows)]
    #[test]
    fn locked_commit_dir_during_restore_archive_rolls_back_drafts_and_never_leaves_pending() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let paths = crate::paths::AppPaths::at(dir.path().join("profile"));
        paths.ensure().unwrap();
        let pool = crate::db::open(&paths.db).unwrap();
        let conn = pool.get().unwrap();
        let note = notes::create(&conn, &notes::NewNote { title: "원본 메모", at: 10, ..Default::default() }).unwrap();
        let backup = crate::backup::create(&conn, &paths.backups).unwrap();

        let saved = synthetic_draft("이미 저장됨", 100);
        crate::drafts::open(&paths, &note, "sess-1").unwrap();
        crate::drafts::put(&paths, &note, "sess-1".into(), 1, saved.clone()).unwrap();
        let saved_content = notes::Content { doc: &saved.doc, text: &saved.text, markdown: &saved.markdown, blobs: &saved.blobs };
        crate::drafts::clear_saved(&paths, note.id, &saved.title, &saved_content).unwrap();
        crate::drafts::put(&paths, &note, "sess-1".into(), 2, synthetic_draft("미저장 초안", 200)).unwrap();

        // Readable (passes validate_before_restore) but blocks renaming draft-commits/ on Windows.
        let commit_path = paths.root.join("draft-commits").join(format!("{}.json", note.id));
        let lock = std::fs::OpenOptions::new().read(true).share_mode(1).open(&commit_path).unwrap();
        assert!(stage_restore_operation(&pool, &paths, &backup, 0).is_err());
        drop(lock);

        assert!(!paths.root.join("restore-pending.db").exists());
        assert!(!paths.root.join("draft-local-invalidated").exists());
        let reopened = crate::drafts::open(&paths, &note, "sess-2").unwrap();
        assert_eq!(reopened.local_after, Some(100));
        assert_eq!(reopened.checkpoint.unwrap().draft.text, "미저장 초안");
    }

    #[test]
    fn commit_note_save_db_failure_after_checkpoint_failure_preserves_previous_draft() {
        let dir = tempfile::tempdir().unwrap();
        let paths = crate::paths::AppPaths::at(dir.path().join("profile"));
        paths.ensure().unwrap();
        let pool = crate::db::open(&paths.db).unwrap();
        let mut conn = pool.get().unwrap();
        let note = notes::create(&conn, &notes::NewNote { title: "원본", at: 10, ..Default::default() }).unwrap();

        let v1 = synthetic_draft("이전 네이티브 초안", 100);
        crate::drafts::open(&paths, &note, "live-session").unwrap();
        crate::drafts::put(&paths, &note, "live-session".into(), 1, v1).unwrap();

        conn.execute_batch("CREATE TRIGGER fail_note_save BEFORE UPDATE ON notes BEGIN SELECT RAISE(FAIL, 'injected db write failure'); END;").unwrap();
        let v2 = synthetic_draft("DB 실패 편집본", 200);
        let v2_content = notes::Content { doc: &v2.doc, text: &v2.text, markdown: &v2.markdown, blobs: &v2.blobs };
        assert!(commit_note_save(&mut conn, &paths, note.id, &v2.title, &v2_content, true, "live-session", true, Some(v2.at), 210).is_err());

        let recovered = crate::drafts::open(&paths, &note, "restarted-session").unwrap();
        assert_eq!(recovered.checkpoint.expect("previous draft must survive DB failure").draft.text, "이전 네이티브 초안");
    }

    #[test]
    fn commit_note_save_with_checkpoint_failed_protects_newer_draft_and_rejects_missing_draft_at() {
        let dir = tempfile::tempdir().unwrap();
        let paths = crate::paths::AppPaths::at(dir.path().join("profile"));
        paths.ensure().unwrap();
        let pool = crate::db::open(&paths.db).unwrap();
        let mut conn = pool.get().unwrap();
        let note = notes::create(&conn, &notes::NewNote { title: "원본", at: 10, ..Default::default() }).unwrap();

        crate::drafts::open(&paths, &note, "live-session").unwrap();
        let newer = synthetic_draft("더 최신 초안", 200);
        crate::drafts::put(&paths, &note, "live-session".into(), 2, newer).unwrap();

        // Missing draft_at must be rejected instead of advancing watermark with saved_at wall clock.
        let older = synthetic_draft("오래된 편집본", 100);
        let older_content = notes::Content { doc: &older.doc, text: &older.text, markdown: &older.markdown, blobs: &older.blobs };
        assert!(commit_note_save(&mut conn, &paths, note.id, &older.title, &older_content, true, "live-session", true, None, 500).is_err());

        // Older checkpoint_failed save with draft_at=100 must not displace newer draft_at=200 on disk.
        commit_note_save(&mut conn, &paths, note.id, &older.title, &older_content, true, "live-session", true, Some(older.at), 500).unwrap();
        let recovered = crate::drafts::open(&paths, &note, "restarted-session").unwrap();
        assert_eq!(recovered.checkpoint.expect("newer draft must not be displaced").draft.text, "더 최신 초안");
        assert_eq!(recovered.local_after, Some(100), "watermark must use draft_at, not saved_at");
    }

    #[cfg(windows)]
    #[test]
    fn commit_note_save_propagates_watermark_write_failure_instead_of_fake_success() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let paths = crate::paths::AppPaths::at(dir.path().join("profile"));
        paths.ensure().unwrap();
        let pool = crate::db::open(&paths.db).unwrap();
        let mut conn = pool.get().unwrap();
        let note = notes::create(&conn, &notes::NewNote { title: "제목", at: 10, ..Default::default() }).unwrap();

        let v1 = synthetic_draft("첫 저장", 100);
        crate::drafts::open(&paths, &note, "live-session").unwrap();
        crate::drafts::put(&paths, &note, "live-session".into(), 1, v1.clone()).unwrap();
        let v1_content = notes::Content { doc: &v1.doc, text: &v1.text, markdown: &v1.markdown, blobs: &v1.blobs };
        commit_note_save(&mut conn, &paths, note.id, &v1.title, &v1_content, false, "live-session", true, Some(v1.at), 110).unwrap();

        // Lock commit watermark file so atomic_write replacement fails while reading still succeeds.
        let commit_path = paths.root.join("draft-commits").join(format!("{}.json", note.id));
        let lock = std::fs::OpenOptions::new().read(true).share_mode(1).open(&commit_path).unwrap();
        let v2 = synthetic_draft("워터마크 실패 저장", 250);
        let v2_content = notes::Content { doc: &v2.doc, text: &v2.text, markdown: &v2.markdown, blobs: &v2.blobs };
        let res = commit_note_save(&mut conn, &paths, note.id, &v2.title, &v2_content, true, "live-session", true, Some(v2.at), 260);
        drop(lock);
        assert!(res.is_err(), "watermark persistence failure must not return fake Ok");
    }

    #[test]
    fn failed_restore_promote_rolls_back_archive_and_keeps_preexisting_invalidation() {
        let dir = tempfile::tempdir().unwrap();
        let paths = crate::paths::AppPaths::at(dir.path().join("profile"));
        paths.ensure().unwrap();
        let pool = crate::db::open(&paths.db).unwrap();
        let conn = pool.get().unwrap();
        let note = notes::create(&conn, &notes::NewNote { title: "원본 메모", at: 10, ..Default::default() }).unwrap();
        let backup = crate::backup::create(&conn, &paths.backups).unwrap();

        let saved = synthetic_draft("이미 저장됨", 100);
        crate::drafts::open(&paths, &note, "sess-1").unwrap();
        crate::drafts::put(&paths, &note, "sess-1".into(), 1, saved.clone()).unwrap();
        let saved_content = notes::Content { doc: &saved.doc, text: &saved.text, markdown: &saved.markdown, blobs: &saved.blobs };
        crate::drafts::clear_saved(&paths, note.id, &saved.title, &saved_content).unwrap();
        crate::drafts::put(&paths, &note, "sess-1".into(), 2, synthetic_draft("미저장 초안", 200)).unwrap();

        // Block promotion of restore-pending.db with a directory so promote() fails AFTER archiving.
        std::fs::create_dir_all(paths.root.join("restore-pending.db")).unwrap();
        assert!(stage_restore_operation(&pool, &paths, &backup, 0).is_err());
        std::fs::remove_dir(paths.root.join("restore-pending.db")).unwrap();

        assert!(!paths.root.join("draft-local-invalidated").exists(), "newly created invalidation marker must roll back");
        let reopened = crate::drafts::open(&paths, &note, "sess-2").unwrap();
        assert_eq!(reopened.local_after, Some(100));
        assert_eq!(reopened.checkpoint.unwrap().draft.text, "미저장 초안");
    }
}
