pub mod classify;
pub mod health;
mod ingest;
pub mod paste;
mod reader;
pub(crate) mod source;
pub mod writer;

use std::sync::MutexGuard;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, SyncSender};
use std::time::Duration;

use clipboard_win::Monitor;
use tauri::{AppHandle, Emitter, Manager};

use crate::db;
use crate::error::{AppError, AppResult};
use crate::state::AppState;
use ingest::{Captured, Ingested};
use reader::Outcome;
use health::{CaptureHealth, CaptureLease, MAX_CAPTURE_ITEMS};

struct QueuedCapture { capture: Captured, _lease: CaptureLease }

/// The boundary "clear all history" and capture share.
///
/// The listener notes the value before it reads the clipboard and the capture carries it
/// through the queue. The clear advances it and the ingest worker compares it, both while
/// holding `storage::lock`. Whichever of the two gets the lock first, a capture read before
/// a clear is never stored after it, and a copy made after the clear is stored as usual.
#[derive(Debug, Default)]
pub struct HistoryEpoch(AtomicU64);

impl HistoryEpoch {
    pub fn current(&self) -> u64 { self.0.load(Ordering::SeqCst) }

    /// In the same critical section as the delete it stands for.
    pub fn advance(&self, _storage: &MutexGuard<'_, ()>) { self.0.fetch_add(1, Ordering::SeqCst); }

    /// False for a capture read before the last clear.
    pub fn is_current(&self, _storage: &MutexGuard<'_, ()>, epoch: u64) -> bool { self.current() == epoch }
}

fn publish_health(app: &AppHandle) {
    let _ = app.emit("capture://health", app.state::<AppState>().capture_health());
}

/// Unwind only one item. A bad image must not permanently disconnect the ingest receiver.
fn process_guarded(health: &CaptureHealth, process: impl FnOnce() -> AppResult<Ingested>) {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(process)) {
        Ok(Ok(Ingested::Stored)) => health.succeeded(db::now_ms()),
        Ok(Ok(Ingested::Skipped(reason))) => health.skipped(reason),
        Ok(Err(_)) => { health.failed("ingest_failed"); log::warn!("clip ingest failed"); }
        Err(_) => { health.recovered(); log::error!("clip ingest panicked; continuing with next capture"); }
    }
}

/// SHA-256 hex of a string; the basis of clip dedup hashes ("t:", "f:" prefixes).
pub fn content_hash(s: &str) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(s.as_bytes()))
}

const RESTART_DELAY: Duration = Duration::from_secs(1);
const COALESCE_DELAY: Duration = Duration::from_millis(100);

/// Starts the clipboard listener and the ingest worker (PRD F2-1).
///
/// The listener only snapshots clipboard data and hands it off, so the clipboard is
/// held open as briefly as possible; decoding, hashing and DB writes happen on the worker.
pub fn start(app: &AppHandle) {
    let (tx, rx) = mpsc::sync_channel::<QueuedCapture>(MAX_CAPTURE_ITEMS);

    let worker_app = app.clone();
    std::thread::Builder::new()
        .name("clip-ingest".into())
        .spawn(move || {
            let health = worker_app.state::<AppState>().capture_health.clone();
            health.running(true);
            publish_health(&worker_app);
            for QueuedCapture { capture, _lease } in rx {
                process_guarded(&health, || ingest::process(&worker_app, capture));
                drop(_lease);
                publish_health(&worker_app);
            }
            health.running(false);
            publish_health(&worker_app);
        })
        .expect("spawn clip-ingest");

    // Supervisor: re-creates the listener if it errors out or panics (PRD §5 stability).
    let app = app.clone();
    std::thread::Builder::new()
        .name("clip-supervisor".into())
        .spawn(move || loop {
            let (watch_app, tx) = (app.clone(), tx.clone());
            let run = std::thread::Builder::new()
                .name("clip-watch".into())
                .spawn(move || watch(&watch_app, &tx))
                .expect("spawn clip-watch");
            match run.join() {
                Ok(Ok(())) => break,
                Ok(Err(e)) => log::error!("clipboard listener stopped: {e}; restarting"),
                Err(_) => log::error!("clipboard listener panicked; restarting"),
            }
            app.state::<AppState>().capture_health.failed("listener_restarting");
            publish_health(&app);
            std::thread::sleep(RESTART_DELAY);
        })
        .expect("spawn clip-supervisor");
}

fn watch(app: &AppHandle, tx: &SyncSender<QueuedCapture>) -> AppResult<()> {
    let mut monitor = Monitor::new().map_err(|e| AppError::Other(format!("clipboard listener: {e}")))?;
    let fmts = reader::Formats::register();
    log::info!("clipboard listener registered");
    loop {
        match monitor.recv() {
            Ok(true) => {}
            Ok(false) => return Ok(()),
            Err(e) => return Err(AppError::Other(format!("clipboard recv: {e}"))),
        }
        // Apps often fire several updates per copy (one per format / OLE flush); coalesce
        // the burst and read once, after the source app has finished writing.
        std::thread::sleep(COALESCE_DELAY);
        while monitor.try_recv().unwrap_or(false) {}
        if let Err(e) = on_change(app, &fmts, tx) {
            log::warn!("clipboard read skipped: {e}");
            app.state::<AppState>().capture_health.failed("clipboard_read_failed");
            publish_health(app);
        }
    }
}

fn on_change(app: &AppHandle, fmts: &reader::Formats, tx: &SyncSender<QueuedCapture>) -> AppResult<()> {
    let state = app.state::<AppState>();
    if state.is_capture_paused() { return Ok(()); }
    // Before the read, never after: content read ahead of a clear must not get the new value.
    let epoch = state.history_epoch.current();
    match reader::read(fmts, &state)? {
        Outcome::Captured { payload, source } => {
            if let Some(lease) = state.capture_health.reserve(payload.resident_bytes()) {
                let queued = QueuedCapture { capture: Captured { payload, source, at: db::now_ms(), epoch }, _lease: lease };
                if tx.try_send(queued).is_err() {
                    state.capture_health.failed("worker_unavailable");
                }
            }
        }
        Outcome::Skipped(reason) => {
            // Paused and our own clipboard writes are intentional, not diagnostic failures.
            if !matches!(reason, "capture_paused" | "self_write") { state.capture_health.skipped(reason); }
        }
    }
    publish_health(app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worker_processes_next_item_after_panic_and_error() {
        let health = CaptureHealth::default();
        process_guarded(&health, || panic!("synthetic worker fault"));
        process_guarded(&health, || Err(AppError::Other("synthetic failure".into())));
        process_guarded(&health, || Ok(Ingested::Stored));
        let s = health.snapshot();
        assert_eq!(s.failed_count, 2);
        assert_eq!(s.worker_restarts, 1);
        assert!(s.last_success_at.is_some());
    }

    #[test]
    fn capture_discarded_by_a_clear_is_reported_as_a_skip_not_a_failure() {
        let health = CaptureHealth::default();
        process_guarded(&health, || Ok(Ingested::Skipped(ingest::HISTORY_CLEARED)));
        let s = health.snapshot();
        assert_eq!((s.skipped_count, s.failed_count, s.last_success_at), (1, 0, None));
        assert_eq!(s.last_error_code.as_deref(), Some("history_cleared"));
    }
}
