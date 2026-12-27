use image::RgbaImage;
use std::io::Read;
use tauri::{AppHandle, Emitter, Manager};

use super::classify::{Kind, classify_text};
use super::reader::{ImageData, Payload};
use super::source::SourceApp;
use crate::blob::BlobStore;
use crate::db::clips::{self, NewClip};
use crate::error::AppResult;
use crate::imaging::{self, MAX_IMAGE_BYTES};
use crate::state::AppState;

pub struct Captured {
    pub payload: Payload,
    pub source: SourceApp,
    pub at: i64,
    /// `HistoryEpoch` noted before the clipboard was read.
    pub epoch: u64,
}

/// What became of a queued capture.
#[derive(Debug, PartialEq, Eq)]
pub enum Ingested {
    Stored,
    Skipped(&'static str),
}

/// Skip reason of a capture that was read before "clear all history" and reached storage after it.
pub const HISTORY_CLEARED: &str = "history_cleared";

/// Decoded image ready for storage: pixels, content hash and PNG bytes for the original.
struct StoredImage {
    rgba: RgbaImage,
    hash: String,
}

fn store_image(blobs: &BlobStore, rgba: RgbaImage, encoded: Option<&[u8]>) -> AppResult<(StoredImage, i64)> {
    let raw = encoded.unwrap_or_default();
    let hash = imaging::content_hash(raw, &rgba);
    let png = match encoded.filter(|b| imaging::is_png(b)) {
        Some(p) => p.to_vec(),
        None => imaging::encode_png(&rgba)?,
    };
    blobs.put_original(&hash, &png)?;
    if let Some(gif) = encoded.filter(|b| imaging::is_gif(b)) {
        blobs.put_gif(&hash, gif)?;
    }
    let byte_size = encoded.map_or(png.len(), <[u8]>::len) as i64;
    Ok((StoredImage { rgba, hash }, byte_size))
}

/// Turns a raw clipboard capture into a stored clip and notifies the UI (PRD §6.4).
pub fn process(app: &AppHandle, cap: Captured) -> AppResult<Ingested> {
    store(&app.state::<AppState>(), cap, |event, id| {
        let _ = app.emit(event, serde_json::json!({ "id": id }));
    })
}

/// The whole ingest of one capture as a single `storage::lock` critical section; `announce`
/// tells the UI about the stored clip before the lock is released.
fn store(state: &AppState, cap: Captured, mut announce: impl FnMut(&'static str, i64)) -> AppResult<Ingested> {
    let storage = crate::storage::lock();
    if state.is_capture_paused() { return Ok(Ingested::Skipped("capture_paused")); }
    // "Clear all history" moved the epoch on under this same lock: this capture was read
    // before it, so storing it now would bring deleted content back.
    if !state.history_epoch.is_current(&storage, cap.epoch) { return Ok(Ingested::Skipped(HISTORY_CLEARED)); }
    // Re-check the latest exclusion policy under the same storage lock used by exclusion updates
    // so captures queued before the user excluded an app are dropped with no DB/blob/event effects.
    if let Some(reason) = state.exclusion_skip_reason(&cap.source) {
        return Ok(Ingested::Skipped(reason));
    }
    let blobs = BlobStore::new(&state.paths);
    let src = &cap.source;
    let base = NewClip {
        source_exe: src.exe.as_deref(),
        source_title: src.title.as_deref(),
        at: cap.at,
        ..Default::default()
    };

    let (upserted, derivative) = match &cap.payload {
        Payload::Text { text, html } => {
            let hash = format!("t:{}", super::content_hash(text.trim()));
            let clip = NewClip {
                kind: Some(classify_text(text)),
                text: Some(text),
                html: html.as_deref(),
                byte_size: text.len() as i64,
                hash: &hash,
                ..base
            };
            (clips::upsert(&*state.pool.get()?, &clip)?, None)
        }
        Payload::Image { data, origin_url } => {
            let (rgba, encoded) = match data {
                ImageData::Png(bytes) => (imaging::decode(bytes)?, Some(bytes.as_slice())),
                ImageData::Dib(bytes) => (imaging::decode_dib(bytes)?, None),
            };
            let (img, byte_size) = store_image(&blobs, rgba, encoded)?;
            let hash = format!("i:{}", img.hash);
            let clip = NewClip {
                kind: Some(Kind::Image),
                blob_hash: Some(&img.hash),
                width: Some(img.rgba.width()),
                height: Some(img.rgba.height()),
                is_capture: src.is_capture_tool() || src.ownerless,
                origin_url: origin_url.as_deref(),
                byte_size,
                hash: &hash,
                ..base
            };
            (clips::upsert(&*state.pool.get()?, &clip)?, Some(img))
        }
        Payload::Files(paths) => {
            let mut sorted = paths.clone();
            sorted.sort();
            let joined = sorted.join("\n");
            let hash = format!("f:{}", super::content_hash(&joined));
            // A single copied image file gets a thumbnail so it shows like an image (PRD F2-A3).
            // With image history off only the path list is kept: no pixels, preview or GIF
            // leave the file (PRD-0.2 E-01).
            let preview = previewable_file(&sorted, state.capture_images()).and_then(|path| image_file_preview(&blobs, path));
            let size = sorted.iter().filter_map(|p| std::fs::metadata(p).ok()).map(|m| m.len() as i64).sum();
            let clip = NewClip {
                kind: Some(Kind::Files),
                text: Some(&joined),
                blob_hash: preview.as_ref().map(|p| p.hash.as_str()),
                width: preview.as_ref().map(|p| p.rgba.width()),
                height: preview.as_ref().map(|p| p.rgba.height()),
                origin_path: (sorted.len() == 1).then(|| sorted[0].as_str()),
                byte_size: size,
                hash: &hash,
                ..base
            };
            (clips::upsert(&*state.pool.get()?, &clip)?, preview)
        }
    };

    let auto_tag_ids = state.auto_tag_ids_for_source(src);
    if !auto_tag_ids.is_empty()
        && let Ok(conn) = state.pool.get()
    {
        let mut tagged = false;
        for tag_id in auto_tag_ids {
            match crate::db::tags::set_clip_tag(&conn, upserted.id, tag_id, true, cap.at) {
                Ok(()) => tagged = true,
                Err(error) => log::debug!("skip auto-tag {tag_id} on clip {}: {error}", upserted.id),
            }
        }
        if tagged {
            announce("tags://changed", upserted.id);
        }
    }

    #[cfg(feature = "native-validation")]
    crate::validation::record("ingest_db_commit", serde_json::json!({"id":upserted.id,"capturedAt":cap.at}));
    if let Some(img) = derivative {
        blobs.put_derivatives(&img.hash, &img.rgba)?;
        // Reading the text happens off the capture path (PRD-0.2 G-01).
        if upserted.image_changed {
            crate::ocr::enqueue(upserted.id, &img.hash, img.rgba);
        }
    }

    announce(if upserted.inserted { "clip://added" } else { "clip://updated" }, upserted.id);
    // Per-clip lines are debug only: at INFO they pushed earlier errors out of the log.
    log::debug!(
        "clip {} id={} source={}",
        if upserted.inserted { "added" } else { "bumped" },
        upserted.id,
        src.exe.as_deref().unwrap_or("-")
    );
    Ok(Ingested::Stored)
}

/// The one copied file whose pixels may be stored as a preview, if any.
fn previewable_file(files: &[String], capture_images: bool) -> Option<&str> {
    match files {
        [only] if capture_images && imaging::is_image_path(only) => Some(only),
        _ => None,
    }
}

fn image_file_preview(blobs: &BlobStore, path: &str) -> Option<StoredImage> {
    let file = std::fs::File::open(path).ok()?;
    if file.metadata().ok()?.len() > MAX_IMAGE_BYTES as u64 {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MAX_IMAGE_BYTES as u64 + 1).read_to_end(&mut bytes).ok()?;
    let rgba = imaging::decode(&bytes).ok()?;
    let hash = imaging::content_hash(&bytes, &rgba);
    if imaging::is_gif(&bytes) {
        // Keep a static fallback for clipboard writers and older export readers.
        blobs.put_original(&hash, &imaging::encode_png(&rgba).ok()?).ok()?;
        blobs.put_gif(&hash, &bytes).ok()?;
    }
    Some(StoredImage { hash, rgba })
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::source::{WindowInfo, resolve};
    use crate::db::clips::ListQuery;

    fn profile() -> (tempfile::TempDir, AppState) {
        let dir = tempfile::tempdir().unwrap();
        let paths = crate::paths::AppPaths::at(dir.path().join("profile"));
        paths.ensure().unwrap();
        let pool = crate::db::open(&paths.db).unwrap();
        (dir, AppState::new(pool, paths))
    }

    /// What the listener queues for one text copy: the epoch is noted before the read.
    fn copied(state: &AppState, text: &str, source: SourceApp) -> Captured {
        let epoch = state.history_epoch.current();
        Captured { payload: Payload::Text { text: text.into(), html: None }, source, at: crate::db::now_ms(), epoch }
    }

    fn found(state: &AppState, query: &str) -> Vec<clips::Clip> {
        let conn = state.pool.get().unwrap();
        clips::list(&conn, &ListQuery { query: Some(query.into()), limit: 50, ..Default::default() }).unwrap()
    }

    fn allowed_source() -> SourceApp {
        SourceApp { exe: Some("notes.exe".into()), ..Default::default() }
    }

    /// Copies made after the clear are stored, also of the very text that was cleared.
    fn assert_copies_after_the_clear_are_recorded(state: &AppState) {
        for text in ["oldsecret copied before the clear", "newentry copied after the clear"] {
            let fresh = copied(state, text, allowed_source());
            assert_eq!(store(state, fresh, |_, _| {}).unwrap(), Ingested::Stored);
        }
        assert_eq!(found(state, "oldsecret").len(), 1);
        assert_eq!(found(state, "newentry").len(), 1);
        assert_eq!(clips::count(&state.pool.get().unwrap()).unwrap(), 2);
    }

    #[test]
    fn clear_that_gets_the_lock_first_discards_the_capture_waiting_behind_it() {
        let (_dir, state) = profile();
        let queued = copied(&state, "oldsecret copied before the clear", allowed_source());
        let outcome = std::thread::scope(|scope| {
            let storage = crate::storage::lock();
            // The worker already has the capture; it can only wait until the clear lets go.
            let worker = scope.spawn(|| store(&state, queued, |_, _| {}));
            crate::commands::clear_clips(&storage, &state, true).unwrap();
            drop(storage);
            worker.join().unwrap().unwrap()
        });
        assert_eq!(outcome, Ingested::Skipped(HISTORY_CLEARED));
        assert!(found(&state, "oldsecret").is_empty());
        assert_eq!(clips::count(&state.pool.get().unwrap()).unwrap(), 0);
        assert_copies_after_the_clear_are_recorded(&state);
    }

    #[test]
    fn capture_stored_first_is_removed_by_the_clear_waiting_behind_it() {
        let (_dir, state) = profile();
        let queued = copied(&state, "oldsecret copied before the clear", allowed_source());
        std::thread::scope(|scope| {
            let mut clear = None;
            // `announce` runs inside the worker's critical section: the clear starts while the
            // worker holds the lock and can only run once the clip is stored.
            let outcome = store(&state, queued, |_, _| {
                clear = Some(scope.spawn(|| {
                    let storage = crate::storage::lock();
                    crate::commands::clear_clips(&storage, &state, true).unwrap()
                }));
            });
            assert_eq!(outcome.unwrap(), Ingested::Stored);
            assert_eq!(clear.unwrap().join().unwrap().len(), 1, "the clear removes the clip stored just before it");
        });
        assert!(found(&state, "oldsecret").is_empty());
        assert_eq!(clips::count(&state.pool.get().unwrap()).unwrap(), 0);
        assert_copies_after_the_clear_are_recorded(&state);
    }

    #[test]
    fn ownerless_clip_is_stored_without_app_or_title_and_owned_clips_keep_only_confirmed_values() {
        let (_dir, state) = profile();
        let window = |pid: u32, exe: &str, title: Option<&str>| {
            Some(WindowInfo { pid, exe: Some(exe.into()), title: title.map(str::to_owned) })
        };
        let notes_front = || window(10, "notes.exe", Some("Shopping list - Notes"));
        let secret_front = || window(20, "secret.exe", Some("Vault - Secret"));
        for (text, source) in [
            // No owner window while the allowed app is in front.
            ("ownerlessclip", resolve(None, notes_front())),
            // The allowed app owns the clipboard through a title-less window, the excluded app is in front.
            ("helperclip", resolve(window(10, "notes.exe", None), secret_front())),
            // The same, with the allowed app's own window in front.
            ("sameprocessclip", resolve(window(10, "notes.exe", None), notes_front())),
        ] {
            assert_eq!(store(&state, copied(&state, text, source), |_, _| {}).unwrap(), Ingested::Stored);
        }
        let stored = |text: &str| {
            let rows = found(&state, text);
            assert_eq!(rows.len(), 1, "{text}");
            (rows[0].source_exe.clone(), rows[0].source_title.clone())
        };
        assert_eq!(stored("ownerlessclip"), (None, None));
        assert_eq!(stored("helperclip"), (Some("notes.exe".into()), None));
        assert_eq!(stored("sameprocessclip"), (Some("notes.exe".into()), Some("Shopping list - Notes".into())));
        // Nothing of the excluded app is in the history, not even for search.
        assert!(found(&state, "secret.exe").is_empty() && found(&state, "Vault").is_empty());
        assert_eq!(found(&state, "notes.exe").len(), 2, "the owner-less clip is not attributed to the app in front");
    }

    #[test]
    fn image_history_off_keeps_copied_image_files_as_paths_only() {
        let one = vec![r"C:\shots\a.png".to_string()];
        assert_eq!(previewable_file(&one, true), Some(r"C:\shots\a.png"));
        assert_eq!(previewable_file(&one, false), None, "image history off must not read the file");
        let two = vec![r"C:\shots\a.png".to_string(), r"C:\shots\b.png".to_string()];
        assert_eq!(previewable_file(&two, true), None);
        assert_eq!(previewable_file(&[r"C:\docs\a.txt".to_string()], true), None);
    }

    #[test]
    fn copied_gif_files_and_encoded_clipboard_gifs_keep_animations_and_valid_png_originals() {
        let dir = tempfile::tempdir().unwrap();
        let paths = crate::paths::AppPaths::at(dir.path().join("profile"));
        paths.ensure().unwrap();
        let store = BlobStore::new(&paths);
        let first = [255, 0, 0, 255];
        let mut hashes = Vec::new();
        for (index, second) in [[0, 255, 0, 255], [0, 0, 255, 255]].iter().enumerate() {
            let bytes = imaging::test_gif(&[first, *second]);
            let source = dir.path().join(format!("{index}.gif"));
            std::fs::write(&source, &bytes).unwrap();
            let image = image_file_preview(&store, source.to_str().unwrap()).unwrap();
            assert_eq!(std::fs::read(store.gif(&image.hash)).unwrap(), bytes);
            assert!(imaging::is_png(&std::fs::read(store.original(&image.hash)).unwrap()));
            assert_eq!(imaging::decode(&std::fs::read(store.original(&image.hash)).unwrap()).unwrap(), image.rgba);
            hashes.push(image.hash);
        }
        assert_ne!(hashes[0], hashes[1]);
        let gif_bytes = imaging::test_gif(&[[10, 20, 30, 255], [40, 50, 60, 255]]);
        let decoded = imaging::decode(&gif_bytes).unwrap();
        let (stored, size) = store_image(&store, decoded.clone(), Some(&gif_bytes)).unwrap();
        assert_eq!(size, gif_bytes.len() as i64);
        assert_eq!(std::fs::read(store.gif(&stored.hash)).unwrap(), gif_bytes);
        assert!(imaging::is_png(&std::fs::read(store.original(&stored.hash)).unwrap()));
        let oversized = dir.path().join("large.gif");
        std::fs::File::create(&oversized).unwrap().set_len(MAX_IMAGE_BYTES as u64 + 1).unwrap();
        assert!(image_file_preview(&store, oversized.to_str().unwrap()).is_none());
    }

    #[test]
    fn late_exclusion_blocks_queued_captures_without_history_loss_blobs_or_events() {
        let (_dir, state) = profile();
        // Existing history from Sample.exe must survive when Sample.exe is later excluded.
        let prior = copied(&state, "existing-sample-history", SourceApp { exe: Some("Sample.exe".into()), ..Default::default() });
        assert_eq!(store(&state, prior, |_, _| {}).unwrap(), Ingested::Stored);

        // Captures read and queued before the user excluded these apps.
        let queued_text = copied(&state, "queued-after-read-secret", SourceApp { exe: Some("Sample.EXE".into()), ..Default::default() });
        let gif_bytes = imaging::test_gif(&[[10, 20, 30, 255], [40, 50, 60, 255]]);
        let queued_image = Captured {
            payload: Payload::Image { data: ImageData::Png(gif_bytes), origin_url: None },
            source: SourceApp { exe: Some("üapp.exe".into()), ..Default::default() },
            at: crate::db::now_ms(),
            epoch: state.history_epoch.current(),
        };
        let queued_ownerless = copied(
            &state,
            "queued-ownerless-secret",
            SourceApp { ownerless: true, foreground_exe: Some("SecretFront.EXE".into()), ..Default::default() },
        );

        // Exclusion update acquires storage::lock ahead of the waiting ingest worker.
        let mut announced = 0usize;
        let text_outcome = std::thread::scope(|scope| {
            let storage = crate::storage::lock();
            let worker = scope.spawn(|| {
                let mut hits = 0usize;
                let res = store(&state, queued_text, |_, _| { hits += 1; });
                (res, hits)
            });
            state.set_excluded_apps(vec![
                "sample.exe".into(),
                "  ÜApp.EXE  ".into(),
                "secretfront.exe".into(),
            ]);
            drop(storage);
            worker.join().unwrap()
        });
        assert_eq!(text_outcome.0.unwrap(), Ingested::Skipped("excluded_app"));
        assert_eq!(text_outcome.1, 0);

        assert_eq!(store(&state, queued_image, |_, _| { announced += 1; }).unwrap(), Ingested::Skipped("excluded_app"));
        assert_eq!(store(&state, queued_ownerless, |_, _| { announced += 1; }).unwrap(), Ingested::Skipped("excluded_app"));
        assert_eq!(announced, 0, "skipped captures must never emit clip events");

        // No blobs or derivative files were written for the skipped queued image.
        for dir in [&state.paths.blobs, &state.paths.thumbs, &state.paths.previews] {
            assert_eq!(std::fs::read_dir(dir).unwrap().count(), 0, "unexpected blob artifact in {dir:?}");
        }
        // Prior clip remains untouched; none of the queued captures were recorded.
        assert_eq!(clips::count(&state.pool.get().unwrap()).unwrap(), 1);
        assert_eq!(found(&state, "existing-sample-history").len(), 1);
        assert!(found(&state, "queued-after-read-secret").is_empty());
        assert!(found(&state, "queued-ownerless-secret").is_empty());
    }

    #[test]
    fn store_fails_closed_for_unidentifiable_source_and_poisoned_policy() {
        let (_dir, state) = profile();
        let mut announced = 0usize;

        // Default exclusion list is non-empty: unidentifiable owned or ownerless captures fail closed.
        for source in [
            SourceApp::default(),
            SourceApp { ownerless: true, foreground_exe: None, ..Default::default() },
        ] {
            let cap = copied(&state, "unidentifiable-capture", source);
            assert_eq!(store(&state, cap, |_, _| { announced += 1; }).unwrap(), Ingested::Skipped("source_unavailable"));
        }
        assert_eq!(announced, 0);
        assert_eq!(clips::count(&state.pool.get().unwrap()).unwrap(), 0);

        // When the exclusion list is empty, an ownerless capture with no foreground exe is allowed.
        state.set_excluded_apps(Vec::new());
        let open = copied(&state, "open-ownerless-capture", SourceApp { ownerless: true, foreground_exe: None, ..Default::default() });
        assert_eq!(store(&state, open, |_, _| { announced += 1; }).unwrap(), Ingested::Stored);
        assert_eq!(announced, 1);

        // Poisoned policy lock fails closed even for an otherwise allowed app.
        state.poison_excluded_apps_for_test();
        let blocked = copied(&state, "after-poison-capture", allowed_source());
        assert_eq!(
            store(&state, blocked, |_, _| { announced += 1; }).unwrap(),
            Ingested::Skipped("privacy_policy_unavailable")
        );
        assert_eq!(announced, 1);
        assert!(found(&state, "after-poison-capture").is_empty());
    }

    #[test]
    fn auto_tag_rules_attach_tags_respect_exclusions_ignore_ownerless_and_survive_stale_ids() {
        let (_dir, state) = profile();
        let (work_id, code_id, deleted_id) = {
            let conn = state.pool.get().unwrap();
            let work = crate::db::tags::create(&conn, "Work", Some("#2563eb"), 100).unwrap();
            let code = crate::db::tags::create(&conn, "Code", Some("#059669"), 101).unwrap();
            let deleted = crate::db::tags::create(&conn, "Temp", Some("#d97706"), 102).unwrap();
            assert!(crate::db::tags::delete(&conn, deleted.id).unwrap());
            (work.id, code.id, deleted.id)
        };

        state.set_excluded_apps(vec!["Secret.exe".into()]);
        state.set_app_rules(vec![
            crate::db::settings::AppRule {
                exe: "Code.exe".into(),
                exclude: false,
                auto_tag_ids: vec![work_id, code_id],
            },
            crate::db::settings::AppRule {
                exe: "Secret.exe".into(),
                exclude: true,
                auto_tag_ids: vec![work_id],
            },
            crate::db::settings::AppRule {
                exe: "StaleOnly.exe".into(),
                exclude: false,
                auto_tag_ids: vec![deleted_id],
            },
            crate::db::settings::AppRule {
                exe: "StaleMixed.exe".into(),
                exclude: false,
                auto_tag_ids: vec![deleted_id, work_id],
            },
        ]);

        // (a) Non-excluded app with auto_tag_ids attaches all tags and announces tags://changed before clip://added.
        let mut events = Vec::new();
        let cap = copied(
            &state,
            "fn main() { println!(\"hello\"); }",
            SourceApp { exe: Some("CODE.EXE".into()), ..Default::default() },
        );
        assert_eq!(store(&state, cap, |ev, id| events.push((ev, id))).unwrap(), Ingested::Stored);
        let code_clips = found(&state, "println");
        assert_eq!(code_clips.len(), 1);
        assert_eq!(code_clips[0].tag_ids, vec![work_id, code_id]);
        assert_eq!(events, vec![("tags://changed", code_clips[0].id), ("clip://added", code_clips[0].id)]);

        // (b) Excluded app still skips capture even when auto_tag_ids is non-empty.
        events.clear();
        let excluded_cap = copied(
            &state,
            "super-secret-token",
            SourceApp { exe: Some("secret.exe".into()), ..Default::default() },
        );
        assert_eq!(
            store(&state, excluded_cap, |ev, id| events.push((ev, id))).unwrap(),
            Ingested::Skipped("excluded_app")
        );
        assert!(events.is_empty());
        assert!(found(&state, "super-secret-token").is_empty());

        // (c) Ownerless clips NEVER receive auto-tags from foreground_exe.
        events.clear();
        let ownerless_cap = copied(
            &state,
            "ownerless-clipboard-entry",
            SourceApp { ownerless: true, foreground_exe: Some("Code.exe".into()), ..Default::default() },
        );
        assert_eq!(store(&state, ownerless_cap, |ev, id| events.push((ev, id))).unwrap(), Ingested::Stored);
        let ownerless_clips = found(&state, "ownerless-clipboard-entry");
        assert_eq!(ownerless_clips.len(), 1);
        assert_eq!(ownerless_clips[0].source_exe, None);
        assert!(ownerless_clips[0].tag_ids.is_empty());
        assert_eq!(events, vec![("clip://added", ownerless_clips[0].id)]);

        // (d) Stale/deleted tag IDs never fail capture; valid sibling tags still attach.
        events.clear();
        let stale_only_cap = copied(
            &state,
            "stale-only-capture",
            SourceApp { exe: Some("StaleOnly.exe".into()), ..Default::default() },
        );
        assert_eq!(store(&state, stale_only_cap, |ev, id| events.push((ev, id))).unwrap(), Ingested::Stored);
        let stale_only_clips = found(&state, "stale-only-capture");
        assert_eq!(stale_only_clips.len(), 1);
        assert!(stale_only_clips[0].tag_ids.is_empty());
        assert_eq!(events, vec![("clip://added", stale_only_clips[0].id)]);

        events.clear();
        let stale_mixed_cap = copied(
            &state,
            "stale-mixed-capture",
            SourceApp { exe: Some("StaleMixed.exe".into()), ..Default::default() },
        );
        assert_eq!(store(&state, stale_mixed_cap, |ev, id| events.push((ev, id))).unwrap(), Ingested::Stored);
        let stale_mixed_clips = found(&state, "stale-mixed-capture");
        assert_eq!(stale_mixed_clips.len(), 1);
        assert_eq!(stale_mixed_clips[0].tag_ids, vec![work_id]);
        assert_eq!(
            events,
            vec![("tags://changed", stale_mixed_clips[0].id), ("clip://added", stale_mixed_clips[0].id)]
        );
    }
}
