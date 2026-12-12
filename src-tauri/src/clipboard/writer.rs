use clipboard_win::{formats, options::NoClear, raw};

use super::reader;
use crate::blob::BlobStore;
use crate::db::clips::ClipContent;
use crate::error::{AppError, AppResult};
use crate::imaging;
use crate::state::AppState;

fn sys(what: &str) -> impl FnOnce(clipboard_win::ErrorCode) -> AppError + '_ {
    move |e| AppError::Other(format!("clipboard {what}: {e}"))
}

fn seq() -> u32 {
    raw::seq_num().map_or(0, |s| s.get())
}

/// Opens the clipboard, runs `fill` (which empties and sets data) and marks every sequence
/// number produced while locked as self-written. A private marker covers format synthesis
/// on close without extending the range into a possible later external write (PRD F2-9).
/// The range is recorded even if `fill` fails half-way.
fn write_marked(state: &AppState, fingerprints: &[String], fill: impl FnOnce() -> AppResult<()>) -> AppResult<()> {
    #[cfg(feature = "native-validation")]
    crate::validation::deny_clipboard_write()?;
    let _clip = reader::open_with_retry()?;
    let before = seq();
    let result = fill();
    // A private marker survives Windows' format synthesis on CloseClipboard. Capture reads it
    // under the lock; no sequence read after unlocking can accidentally include another app.
    if let Some(format) = raw::register_format(reader::SELF_WRITE_FORMAT) {
        let mut marker = state.next_self_write_marker().to_vec();
        for fingerprint in fingerprints { marker.extend_from_slice(fingerprint.as_bytes()); }
        let _ = raw::set_without_clear(format.get(), &marker);
    }
    let after = seq();
    if after != 0 {
        state.mark_self_write(before, after);
    }
    result
}

/// Puts a list of files on the clipboard as CF_HDROP (used for "paste as file").
pub fn write_files(state: &AppState, paths: &[String]) -> AppResult<()> {
    write_marked(state, &[reader::files_fingerprint(paths)], || {
        raw::empty().map_err(sys("empty"))?;
        raw::set_file_list_with(paths, NoClear).map_err(sys("set files"))?;
        Ok(())
    })
}

/// Copies plain Unicode text without adding it back to this app's history.
pub fn write_text(state: &AppState, text: &str) -> AppResult<()> {
    write_marked(state, &[reader::text_fingerprint(text, None)], || {
        raw::empty().map_err(sys("empty"))?;
        raw::set_string_with(text, NoClear).map_err(sys("set text"))?;
        Ok(())
    })
}

/// Puts a stored clip back on the system clipboard and marks the write as our own so the
/// listener does not record it again (PRD F2-9). Images are written as PNG + CF_DIB; Windows
/// synthesizes CF_DIBV5 / CF_BITMAP for apps that want those (PRD F3-14). Text clips with
/// stored HTML get `HTML Format` too; clear `clip.html` to write plain text only.
pub fn write(state: &AppState, clip: &ClipContent) -> AppResult<()> {
    let image = match (clip.kind.as_str(), clip.blob_hash.as_deref()) {
        ("image", Some(hash)) => {
            let store = BlobStore::new(&state.paths);
            let png = std::fs::read(store.original(hash))?;
            let dib = imaging::encode_dib(&imaging::decode(&png)?);
            let gif = std::fs::read(store.gif(hash)).ok().filter(|b| imaging::is_gif(b));
            Some((png, dib, gif))
        }
        _ => None,
    };

    let fingerprints = match (&image, clip.kind.as_str()) {
        (Some((png, dib, gif)), _) => {
            let mut list = vec![reader::image_fingerprint(png), reader::image_fingerprint(dib)];
            if let Some(gif) = gif { list.push(reader::image_fingerprint(gif)); }
            list
        }
        (_, "files") => vec![reader::files_fingerprint(&clip.text.as_deref().unwrap_or_default().lines().map(str::to_owned).collect::<Vec<_>>())],
        _ => vec![reader::text_fingerprint(clip.text.as_deref().unwrap_or_default(), clip.html.as_deref())],
    };
    write_marked(state, &fingerprints, || {
        raw::empty().map_err(sys("empty"))?;
        match (clip.kind.as_str(), image) {
            ("files", _) => {
                let paths: Vec<&str> = clip.text.as_deref().unwrap_or_default().lines().collect();
                raw::set_file_list_with(&paths, NoClear).map_err(sys("set files"))?;
            }
            (_, Some((png, dib, gif))) => {
                if let Some(gif) = gif {
                    for name in ["GIF", "image/gif"] {
                        if let Some(format) = raw::register_format(name) {
                            raw::set_without_clear(format.get(), &gif).map_err(sys("set gif"))?;
                        }
                    }
                }
                if let Some(png_format) = raw::register_format("PNG") {
                    raw::set_without_clear(png_format.get(), &png).map_err(sys("set png"))?;
                }
                raw::set_without_clear(formats::CF_DIB, &dib).map_err(sys("set dib"))?;
            }
            _ => {
                raw::set_string_with(clip.text.as_deref().unwrap_or_default(), NoClear).map_err(sys("set text"))?;
                // Rich targets (Word, mail, editors) pick up the formatting; plain ones the text (PRD F2-3).
                if let (Some(html), Some(format)) = (clip.html.as_deref(), raw::register_format("HTML Format")) {
                    raw::set_html(format.get(), html).map_err(sys("set html"))?;
                }
            }
        }
        Ok(())
    })
}
