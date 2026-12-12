//! Correlated renderer save acknowledgements before any destructive window action.
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

use crate::error::{AppError, AppResult};

const FLUSH_TIMEOUT: Duration = Duration::from_secs(30);
static NEXT_REQUEST: AtomicU64 = AtomicU64::new(1);
static TRANSITION: AtomicBool = AtomicBool::new(false);
static PENDING: LazyLock<Mutex<HashMap<u64, Pending>>> = LazyLock::new(Default::default);

struct Pending { id: i64, result: Sender<bool> }

fn error() -> AppError { AppError::Other(crate::i18n::t("err.noteSaveFailed")) }

/// Prevents a second close/quit/restore from racing an active freeze operation.
pub struct FreezeGuard { app: AppHandle, labels: Vec<String> }

impl Drop for FreezeGuard {
    fn drop(&mut self) {
        for label in &self.labels {
            let _ = self.app.emit_to(label, "note://resume", serde_json::json!({}));
        }
        TRANSITION.store(false, Ordering::SeqCst);
    }
}

pub fn is_transitioning() -> bool { TRANSITION.load(Ordering::SeqCst) }

pub fn ensure_available() -> AppResult<()> {
    if is_transitioning() { Err(error()) } else { Ok(()) }
}

/// ACKs are accepted only from the note webview associated with this request.
#[tauri::command]
pub fn note_flush_ack(window: WebviewWindow, id: i64, request: u64, success: bool) -> AppResult<()> {
    if window.label() != crate::stickies::label(id) { return Err(error()); }
    acknowledge(&mut PENDING.lock().unwrap_or_else(|p| p.into_inner()), id, request, success)
}

fn acknowledge(pending: &mut HashMap<u64, Pending>, id: i64, request: u64, success: bool) -> AppResult<()> {
    if pending.get(&request).is_none_or(|entry| entry.id != id) { return Err(error()); }
    if let Some(entry) = pending.remove(&request) { let _ = entry.result.send(success); }
    Ok(())
}

pub async fn flush_one(app: &AppHandle, id: i64) -> AppResult<FreezeGuard> {
    flush(app, Some(vec![id])).await
}

pub async fn flush_many(app: &AppHandle, ids: &[i64]) -> AppResult<FreezeGuard> {
    flush(app, Some(ids.to_vec())).await
}

pub async fn flush_all(app: &AppHandle) -> AppResult<FreezeGuard> {
    flush(app, None).await
}

async fn flush(app: &AppHandle, only: Option<Vec<i64>>) -> AppResult<FreezeGuard> {
    // Include a note whose creation was already in flight before freezing the set.
    let storage = crate::storage::lock();
    if TRANSITION.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).is_err() { return Err(error()); }
    // A note window that is still loading (startup restores them one by one) cannot ACK
    // yet and has nothing to save; waiting for it would only time out.
    let labels: Vec<String> = app.webview_windows().keys().filter(|label| {
        label.strip_prefix("note-").and_then(|s| s.parse::<i64>().ok()).is_some_and(|id| only.as_ref().is_none_or(|ids| ids.contains(&id)))
            && crate::stickies::answers_flush(label)
    }).cloned().collect();
    let guard = FreezeGuard { app: app.clone(), labels: labels.clone() };
    drop(storage);
    let app = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let deadline = Instant::now() + FLUSH_TIMEOUT;
        let mut waits = Vec::new();
        for label in &labels {
            let id = label.strip_prefix("note-").and_then(|s| s.parse::<i64>().ok()).ok_or_else(error)?;
            let request = NEXT_REQUEST.fetch_add(1, Ordering::Relaxed);
            let (tx, rx) = mpsc::channel();
            PENDING.lock().unwrap_or_else(|p| p.into_inner()).insert(request, Pending { id, result: tx });
            if app.emit_to(label, "note://flush", serde_json::json!({ "id": id, "request": request })).is_err() {
                PENDING.lock().unwrap_or_else(|p| p.into_inner()).remove(&request);
                for (request, _) in waits { PENDING.lock().unwrap_or_else(|p| p.into_inner()).remove(&request); }
                return Err(error());
            }
            waits.push((request, rx));
        }
        let mut failed = false;
        for (request, rx) in waits {
            if rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) != Ok(true) { failed = true; }
            PENDING.lock().unwrap_or_else(|p| p.into_inner()).remove(&request);
        }
        if failed {
            for label in &labels {
                let _ = app.emit_to(label, "note://resume", serde_json::json!({ "timeout": true }));
                if let Some(window) = app.get_webview_window(label) { let _ = window.show(); }
            }
            Err(error())
        } else {
            crate::stickies::flush_geometry(&app)?;
            crate::flyout::flush_geometry(&app)?;
            Ok(())
        }
    }).await.map_err(|_| error())?;
    result?;
    Ok(guard)
}

pub async fn hide(app: &AppHandle, id: i64) -> AppResult<()> {
    let _guard = flush_one(app, id).await?;
    crate::stickies::hide(app, id)
}

pub async fn trash(app: &AppHandle, id: i64) -> AppResult<()> {
    let _guard = flush_one(app, id).await?;
    crate::stickies::trash(app, id)
}

pub fn quit(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        match flush_all(&app).await {
            Ok(guard) => {
                app.state::<crate::state::AppState>().set_capture_paused(true);
                let storage = crate::storage::lock();
                let state = app.state::<crate::state::AppState>();
                if let Err(error) = crate::blob::BlobStore::new(&state.paths).clear_upload_leases() {
                    log::warn!("saved notes but retained image recovery record: {error}");
                }
                drop(storage);
                // exit queues the event; keep renderers frozen until the process is gone.
                std::mem::forget(guard);
                app.exit(0);
            }
            Err(e) => {
                log::warn!("quit cancelled: {e}");
                use tauri_plugin_dialog::DialogExt;
                app.dialog().message(crate::i18n::t("err.noteSaveFailed")).title(crate::i18n::t("app.name")).show(|_| {});
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn acknowledgement_must_match_note_and_request_and_preserves_failure() {
        let (tx, rx) = mpsc::channel();
        let mut pending = HashMap::from([(7, Pending { id: 3, result: tx })]);
        assert!(acknowledge(&mut pending, 4, 7, true).is_err());
        assert!(pending.contains_key(&7));
        assert!(acknowledge(&mut pending, 3, 8, true).is_err());
        acknowledge(&mut pending, 3, 7, false).unwrap();
        assert!(!rx.recv().unwrap());
        assert!(acknowledge(&mut pending, 3, 7, true).is_err());
    }
}
