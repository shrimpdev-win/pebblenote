//! Text in image clips, read with the OCR engine built into Windows (PRD-0.2 G-01).
//!
//! Everything stays on the device: Windows.Media.Ocr runs locally with the recognizer of
//! the user's profile language (or the first installed one). New image clips are read once
//! on a background thread and the text is stored in `clips.ocr_text`, which the full-text
//! index already covers, so search finds words inside screenshots.

use std::sync::mpsc::{SyncSender, TrySendError, sync_channel};
use std::sync::OnceLock;

use image::RgbaImage;
use tauri::{AppHandle, Manager};

use crate::error::{AppError, AppResult};
use crate::state::AppState;

/// Pending images; when full, newer captures simply skip OCR (search falls back to the
/// on-demand path). Each entry holds decoded pixels, so the queue stays short.
const QUEUE: usize = 4;
/// Images are scaled down to at most this many pixels on the long side before reading.
const FALLBACK_MAX_DIMENSION: u32 = 2600;
/// Text longer than this is cut; screenshots of long documents are rarely searched past it.
const MAX_TEXT_CHARS: usize = 20_000;

struct Job {
    clip_id: i64,
    hash: String,
    pixels: RgbaImage,
}

static WORKER: OnceLock<SyncSender<Job>> = OnceLock::new();

pub fn start(app: &AppHandle) {
    let (tx, rx) = sync_channel::<Job>(QUEUE);
    if WORKER.set(tx).is_err() {
        return;
    }
    let app = app.clone();
    let spawned = std::thread::Builder::new().name("ocr".into()).spawn(move || {
        init_thread();
        for job in rx {
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| recognize(&job.pixels)));
            match outcome {
                Ok(Ok(Some(text))) => {
                    if let Err(e) = store(&app, job.clip_id, &job.hash, &text) {
                        log::debug!("ocr store clip {}: {e}", job.clip_id);
                    }
                }
                Ok(Ok(None)) => {}
                Ok(Err(e)) => log::debug!("ocr clip {}: {e}", job.clip_id),
                Err(_) => log::warn!("ocr panicked on clip {}", job.clip_id),
            }
        }
    });
    if let Err(e) = spawned {
        log::warn!("ocr worker could not start: {e}");
    }
}

/// Queues a freshly stored image clip. Takes the pixels after derivative generation,
/// avoiding a second full-resolution allocation even when the queue is already full.
/// Never blocks the capture path.
pub fn enqueue(clip_id: i64, hash: &str, pixels: RgbaImage) {
    let Some(tx) = WORKER.get() else { return };
    let job = Job { clip_id, hash: hash.to_string(), pixels };
    enqueue_job(tx, job);
}

fn enqueue_job(tx: &SyncSender<Job>, job: Job) {
    let clip_id = job.clip_id;
    if let Err(TrySendError::Full(_)) = tx.try_send(job) {
        log::debug!("ocr queue full; clip {clip_id} is read on demand");
    }
}

/// Saves the text unless the clip changed meanwhile (deleted or replaced by another image).
fn store(app: &AppHandle, clip_id: i64, hash: &str, text: &str) -> AppResult<()> {
    let conn = app.state::<AppState>().pool.get()?;
    conn.execute(
        "UPDATE clips SET ocr_text = ?1 WHERE id = ?2 AND blob_hash = ?3 AND (ocr_text IS NULL OR ocr_text <> ?1)",
        r2d2_sqlite::rusqlite::params![text, clip_id, hash],
    )?;
    Ok(())
}

/// Text of an image clip for "copy text in image": stored text, or read now.
pub fn text_for_clip(app: &AppHandle, clip_id: i64) -> AppResult<String> {
    let state = app.state::<AppState>();
    let (hash, stored): (Option<String>, Option<String>) = state.pool.get()?.query_row(
        "SELECT blob_hash, ocr_text FROM clips WHERE id = ?1",
        [clip_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    ).map_err(|_| AppError::Other(crate::i18n::t("err.clipNotFound")))?;
    if let Some(text) = stored.filter(|text| !text.trim().is_empty()) {
        return Ok(text);
    }
    let hash = hash.ok_or_else(|| AppError::Other(crate::i18n::t("err.notImage")))?;
    let blobs = crate::blob::BlobStore::new(&state.paths);
    let path = [blobs.original(&hash), blobs.preview(&hash)].into_iter().find(|p| p.is_file())
        .ok_or_else(|| AppError::Other(crate::i18n::t("err.noImageData")))?;
    let bytes = std::fs::read(path)?;
    let pixels = crate::imaging::decode(&bytes)?;
    // WinRT needs an initialized apartment; command threads are pooled, so do it per call.
    init_thread();
    let text = recognize(&pixels)?.ok_or_else(|| AppError::Other(crate::i18n::t("err.ocrNoText")))?;
    let _ = store(app, clip_id, &hash, &text);
    Ok(text)
}

#[cfg(windows)]
fn init_thread() {
    use windows::Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize};
    // Already initialized (S_FALSE / RPC_E_CHANGED_MODE) is fine for these calls.
    let _ = unsafe { RoInitialize(RO_INIT_MULTITHREADED) };
}

#[cfg(not(windows))]
fn init_thread() {}

/// Reads the text in an image. None when nothing was recognized.
#[cfg(windows)]
pub fn recognize(pixels: &RgbaImage) -> AppResult<Option<String>> {
    use windows::Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap};
    use windows::Media::Ocr::OcrEngine;
    use windows::Security::Cryptography::CryptographicBuffer;

    let unavailable = |e: windows::core::Error| AppError::Other(crate::i18n::tf("err.ocrUnavailable", &[("e", &e.message())]));
    let engine = OcrEngine::TryCreateFromUserProfileLanguages().map_err(unavailable)?;
    let limit = OcrEngine::MaxImageDimension().unwrap_or(FALLBACK_MAX_DIMENSION).max(64);
    let fitted;
    let image = if pixels.width() > limit || pixels.height() > limit {
        fitted = crate::imaging::fit(pixels, limit);
        &fitted
    } else {
        pixels
    };
    let mut bgra = image.as_raw().clone();
    for px in bgra.as_chunks_mut::<4>().0 {
        px.swap(0, 2);
    }
    let buffer = CryptographicBuffer::CreateFromByteArray(&bgra).map_err(unavailable)?;
    let bitmap = SoftwareBitmap::CreateCopyFromBuffer(&buffer, BitmapPixelFormat::Bgra8, image.width() as i32, image.height() as i32)
        .map_err(unavailable)?;
    let result = engine.RecognizeAsync(&bitmap).map_err(unavailable)?.join().map_err(unavailable)?;
    let mut lines = Vec::new();
    for line in result.Lines().map_err(unavailable)? {
        let text = line.Text().map_err(unavailable)?.to_string();
        if !text.trim().is_empty() {
            lines.push(text);
        }
    }
    let mut text = lines.join("\n");
    if text.chars().count() > MAX_TEXT_CHARS {
        text = text.chars().take(MAX_TEXT_CHARS).collect();
    }
    Ok((!text.trim().is_empty()).then_some(text))
}

#[cfg(not(windows))]
pub fn recognize(_pixels: &RgbaImage) -> AppResult<Option<String>> {
    Ok(None)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    /// Real Windows OCR on a rendered sample. Machines without any OCR language component
    /// report it and skip instead of failing.
    #[test]
    fn reads_text_from_a_rendered_sample() {
        init_thread();
        let bytes = std::fs::read(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/ocr-sample.png")).unwrap();
        let pixels = crate::imaging::decode(&bytes).unwrap();
        match recognize(&pixels) {
            Ok(Some(text)) => assert!(
                (text.contains("PebbleNote") || text.contains("PebbleN0te")) && text.contains("2026"),
                "recognized: {text}"
            ),
            Ok(None) => panic!("no text recognized in the sample"),
            Err(e) => eprintln!("skipped: Windows OCR unavailable here: {e}"),
        }
    }

    #[test]
    fn queue_transfers_pixels_without_copying_and_drops_overflow_without_blocking() {
        let (tx, rx) = sync_channel(1);
        let pixels = RgbaImage::new(4, 4);
        let allocation = pixels.as_ptr();
        enqueue_job(&tx, Job { clip_id: 1, hash: "a".into(), pixels });
        enqueue_job(&tx, Job { clip_id: 2, hash: "b".into(), pixels: RgbaImage::new(4, 4) });
        let received = rx.try_recv().unwrap();
        assert_eq!(received.clip_id, 1, "a full queue keeps the earlier job");
        assert_eq!(received.pixels.as_ptr(), allocation, "queued pixels reuse the capture allocation");
        assert!(rx.try_recv().is_err(), "overflow is dropped without waiting for OCR");
        drop(rx);
        enqueue_job(&tx, Job { clip_id: 3, hash: "c".into(), pixels: RgbaImage::new(4, 4) });
    }
}
