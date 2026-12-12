use std::time::Duration;
use std::sync::MutexGuard;

use tauri::{AppHandle, Emitter, Manager};

use crate::blob::BlobStore;
use crate::db::{self, clips, notes, settings};
use crate::error::AppResult;
use crate::state::AppState;
use crate::paths::AppPaths;
use r2d2_sqlite::rusqlite::Connection;

const INTERVAL: Duration = Duration::from_secs(60 * 60);
/// The first run waits until startup has settled: the daily backup reads the whole database
/// and holds the storage lock, which would otherwise delay restoring notes (PRD-0.2 B-03).
const FIRST_RUN_DELAY: Duration = Duration::from_secs(3 * 60);
const BLOB_MIN_AGE: Duration = Duration::from_secs(10 * 60);
const TRASH_DAYS: i64 = 30;

/// Runs the cleanup job a few minutes after startup and then hourly (PRD F7-1, F7-2).
/// A panic in one run is logged and the next run still happens (PRD-0.2 A-08).
pub fn start(app: &AppHandle) {
    let app = app.clone();
    let spawned = std::thread::Builder::new()
        .name("retention".into())
        .spawn(move || {
            std::thread::sleep(FIRST_RUN_DELAY);
            loop {
                match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run_once(&app))) {
                    Ok(Ok(())) => {}
                    Ok(Err(e)) => log::warn!("retention failed: {e}"),
                    Err(_) => log::error!("retention panicked; the next run is still scheduled"),
                }
                std::thread::sleep(INTERVAL);
            }
        });
    if let Err(e) = spawned {
        log::error!("retention thread could not start: {e}");
    }
}

pub fn run_once(app: &AppHandle) -> AppResult<()> {
    let state = app.state::<AppState>();
    let (removed, files) = {
        // All reference writers use the same lock. The snapshot and the deletion form
        // one operation, so neither a new reference nor another GC can interleave.
        let operation = crate::storage::lock();
        if crate::lifecycle::is_transitioning() { return Ok(()); }
        let conn = state.pool.get()?;
        let days = settings::get_or(&conn, settings::RETENTION_DAYS, settings::DEFAULT_RETENTION_DAYS)?;
        let max = settings::get_or(&conn, settings::MAX_ITEMS, settings::DEFAULT_MAX_ITEMS)?;
        let now = db::now_ms();
        let removed = clips::prune(&conn, now, days, max)?;
        let cutoff = now - TRASH_DAYS * 86_400_000;
        let retiring: Vec<i64> = conn.prepare("SELECT id FROM notes WHERE deleted_at IS NOT NULL AND deleted_at < ?1")?
            .query_map([cutoff], |row| row.get(0))?.collect::<Result<_, _>>()?;
        // A reused SQLite row id must never inherit an old browser-cache draft.
        for id in &retiring { crate::drafts::retire_before_purge(&state.paths, *id)?; }
        let purged = notes::purge_trash_before(&conn, cutoff)?;
        for id in retiring { crate::drafts::discard_purged(&state.paths, id)?; }
        if purged > 0 {
            log::info!("retention: {purged} notes purged from trash");
        }
        match daily_backup(&state.paths) {
            Ok(Some(path)) => log::info!("daily backup: {}", path.display()),
            Ok(None) => {}
            Err(e) => log::warn!("daily backup failed: {e}"),
        }
        let files = collect_images(&operation, &conn, &state.paths, BLOB_MIN_AGE);
        (removed, files)
    };
    // Pruning has already committed even when a damaged backup makes image GC fail closed.
    if !removed.is_empty() {
        let _ = app.emit("clip://removed", serde_json::json!({ "ids": removed }));
    }
    let files = files?;
    log::info!("retention: {} clips, {} blob files removed", removed.len(), files);
    Ok(())
}

/// The snapshot uses its own connection without memory mapping, so reading a large database
/// once a day does not map it into the app's working set (PRD-0.2 B-03).
fn daily_backup(paths: &AppPaths) -> AppResult<Option<std::path::PathBuf>> {
    let conn = Connection::open(&paths.db)?;
    conn.busy_timeout(Duration::from_secs(5))?;
    conn.pragma_update(None, "mmap_size", 0)?;
    crate::backup::daily(&conn, &paths.backups)
}

fn collect_images(_ownership: &MutexGuard<'static, ()>, conn: &Connection, paths: &AppPaths, min_age: Duration) -> AppResult<usize> {
    let mut referenced = clips::referenced_blobs(conn)?;
    referenced.extend(notes::background_blobs(conn)?);
    referenced.extend(settings::referenced_blobs(conn)?);
    // An unreadable retained backup returns Err: do not delete potentially recoverable images.
    referenced.extend(crate::backup::referenced_blobs(&paths.backups)?);
    referenced.extend(crate::drafts::referenced_blobs(paths)?);
    BlobStore::new(paths).gc(&referenced, min_age)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::SystemTime;

    fn old_file(store: &BlobStore, hash: &str) {
        store.put_original(hash, b"image").unwrap();
        std::fs::OpenOptions::new().write(true).open(store.original(hash)).unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(3600)).unwrap();
    }

    #[test]
    fn gallery_default_icon_and_backup_references_protect_gifs_and_corrupt_settings_stop_gc() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().to_path_buf()); paths.ensure().unwrap();
        let pool = db::open(&paths.db).unwrap();
        let conn = pool.get().unwrap();
        let store = BlobStore::new(&paths);
        let (gallery, default, icon, orphan) = ("1".repeat(64), "2".repeat(64), "3".repeat(64), "4".repeat(64));
        for hash in [&gallery, &default, &icon, &orphan] {
            old_file(&store, hash);
            store.put_gif(hash, b"GIF89a...").unwrap();
        }
        settings::add_note_background(&conn, &gallery).unwrap();
        settings::set(&conn, settings::DEFAULT_NOTE_BG, &notes::Background { hash: default.clone(), tint: 64, blur: false, pos: 50 }).unwrap();
        settings::set(&conn, settings::CUSTOM_APP_ICON, &icon).unwrap();
        let snapshot = crate::backup::create(&conn, &paths.backups).unwrap();
        let operation = crate::storage::lock();
        assert_eq!(collect_images(&operation, &conn, &paths, Duration::ZERO).unwrap(), 2);
        assert!(!store.gif(&orphan).exists());
        for hash in [&gallery, &default, &icon] { assert!(store.gif(hash).exists()); }
        conn.execute("UPDATE settings SET value='broken' WHERE key=?1", [settings::NOTE_BACKGROUNDS]).unwrap();
        old_file(&store, &orphan);
        assert!(collect_images(&operation, &conn, &paths, Duration::ZERO).is_err());
        assert!(store.original(&orphan).exists());
        for key in [settings::NOTE_BACKGROUNDS, settings::DEFAULT_NOTE_BG, settings::CUSTOM_APP_ICON] { settings::remove(&conn, key).unwrap(); }
        assert_eq!(collect_images(&operation, &conn, &paths, Duration::ZERO).unwrap(), 1);
        for hash in [&gallery, &default, &icon] { assert!(store.gif(hash).exists()); }
        std::fs::remove_file(snapshot).unwrap();
        assert_eq!(collect_images(&operation, &conn, &paths, Duration::ZERO).unwrap(), 6);
    }

    #[test]
    fn unselected_random_candidates_survive_gallery_removal_and_retained_backup_gc() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().to_path_buf()); paths.ensure().unwrap();
        let pool = db::open(&paths.db).unwrap();
        let conn = pool.get().unwrap();
        let store = BlobStore::new(&paths);
        let choices = vec!["a".repeat(64), "b".repeat(64)];
        for hash in &choices { old_file(&store, hash); store.put_gif(hash, b"GIF89a...").unwrap(); }
        let note = notes::create(&conn, &notes::NewNote::default()).unwrap();
        let selected = notes::Background { hash: choices[0].clone(), tint: 64, blur: false, pos: 50 };
        notes::set_background_with_choices(&conn, note.id, Some(&selected), &choices).unwrap();
        for hash in &choices { settings::add_note_background(&conn, hash).unwrap(); settings::remove_note_background(&conn, hash).unwrap(); }
        let operation = crate::storage::lock();
        assert_eq!(collect_images(&operation, &conn, &paths, Duration::ZERO).unwrap(), 0);
        assert!(store.gif(&choices[1]).exists(), "unselected animation is a retained reference");
        let snapshot = crate::backup::create(&conn, &paths.backups).unwrap();
        conn.execute("DELETE FROM notes", []).unwrap();
        assert_eq!(collect_images(&operation, &conn, &paths, Duration::ZERO).unwrap(), 0);
        std::fs::remove_file(snapshot).unwrap();
        assert_eq!(collect_images(&operation, &conn, &paths, Duration::ZERO).unwrap(), 4);
    }

    #[test]
    fn collection_waits_for_reference_writer_then_reads_latest_state() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().to_path_buf());
        paths.ensure().unwrap();
        let pool = db::open(&paths.db).unwrap();
        let store = BlobStore::new(&paths);
        let hash = "a".repeat(64);
        old_file(&store, &hash);
        let operation = crate::storage::lock();
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let worker_paths = paths.clone();
        let worker_pool = pool.clone();
        let worker = std::thread::spawn(move || {
            started_tx.send(()).unwrap();
            let operation = crate::storage::lock();
            collect_images(&operation, &worker_pool.get().unwrap(), &worker_paths, Duration::ZERO).unwrap()
        });
        started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let conn = pool.get().unwrap();
        let note = notes::create(&conn, &notes::NewNote { at: 1, ..Default::default() }).unwrap();
        notes::set_background(&conn, note.id, Some(&notes::Background { hash: hash.clone(), tint: 64, blur: false, pos: 50 })).unwrap();
        drop(conn);
        drop(operation);
        assert_eq!(worker.join().unwrap(), 0);
        assert!(store.original(&hash).exists());
    }

    #[test]
    fn backup_and_upload_references_survive_gc_and_corruption_fails_closed() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().to_path_buf());
        paths.ensure().unwrap();
        let pool = db::open(&paths.db).unwrap();
        let conn = pool.get().unwrap();
        let store = BlobStore::new(&paths);
        let (backed, upload, orphan) = ("b".repeat(64), "c".repeat(64), "d".repeat(64));
        for hash in [&backed, &upload, &orphan] { old_file(&store, hash); }
        let note = notes::create(&conn, &notes::NewNote { at: 1, ..Default::default() }).unwrap();
        notes::set_background(&conn, note.id, Some(&notes::Background { hash: backed.clone(), tint: 64, blur: false, pos: 50 })).unwrap();
        let snapshot = crate::backup::create(&conn, &paths.backups).unwrap();
        notes::set_background(&conn, note.id, None).unwrap();
        store.lease_upload(&upload).unwrap();
        let operation = crate::storage::lock();
        assert_eq!(collect_images(&operation, &conn, &paths, Duration::ZERO).unwrap(), 1);
        assert!(store.original(&backed).exists());
        assert!(store.original(&upload).exists());
        old_file(&store, &orphan);
        let broken = paths.backups.join("pebblenote-broken.db");
        std::fs::write(&broken, b"invalid").unwrap();
        assert!(collect_images(&operation, &conn, &paths, Duration::ZERO).is_err());
        assert!(store.original(&orphan).exists());
        std::fs::remove_file(broken).unwrap();
        std::fs::remove_file(snapshot).unwrap();
        assert_eq!(collect_images(&operation, &conn, &paths, Duration::ZERO).unwrap(), 2);
        assert!(store.original(&upload).exists());
    }

    #[test]
    fn native_draft_references_survive_startup_gc_and_corruption_fails_closed() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().to_path_buf()); paths.ensure().unwrap();
        let pool = db::open(&paths.db).unwrap();
        let mut conn = pool.get().unwrap();
        let store = BlobStore::new(&paths);
        let hash = "e".repeat(64); old_file(&store, &hash);
        let note = notes::create(&conn, &notes::NewNote { at: 1, ..Default::default() }).unwrap();
        let draft = crate::drafts::Draft { version: 1, title: "draft image".into(),
            doc: serde_json::json!({"type":"doc","content":[{"type":"image","attrs":{"src":format!("http://mmblob.localhost/orig/{hash}")}}]}).to_string(),
            text: "".into(), markdown: "image".into(), blobs: vec![hash.clone()], at: 2 };
        let operation = crate::storage::lock();
        crate::drafts::open(&paths, &note, "gc").unwrap();
        crate::drafts::put(&paths, &note, "gc".into(), 1, draft.clone()).unwrap();
        assert_eq!(collect_images(&operation, &conn, &paths, Duration::ZERO).unwrap(), 0);
        assert!(store.original(&hash).exists());
        let journal = paths.root.join("drafts").join(format!("{}.json", note.id));
        let valid = std::fs::read(&journal).unwrap();
        std::fs::write(&journal, b"broken").unwrap();
        assert!(collect_images(&operation, &conn, &paths, Duration::ZERO).is_err());
        assert!(store.original(&hash).exists());
        std::fs::write(&journal, valid).unwrap();
        let content = notes::Content { doc: &draft.doc, text: &draft.text, markdown: &draft.markdown, blobs: &draft.blobs };
        notes::save_editor(&mut conn, note.id, &draft.title, &content, 3).unwrap();
        crate::drafts::clear_saved(&paths, note.id, &draft.title, &content).unwrap();
        assert_eq!(collect_images(&operation, &conn, &paths, Duration::ZERO).unwrap(), 0);
        assert!(!journal.exists());
    }
}
