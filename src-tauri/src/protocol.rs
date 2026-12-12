use tauri::http::{Request, Response, StatusCode, header};
use tauri::{AppHandle, Manager, UriSchemeContext, UriSchemeResponder, Wry};
use std::io::Read;

use crate::blob::{BlobStore, is_valid_hash};
use crate::state::AppState;

pub const SCHEME: &str = "mmblob";

/// Serves stored images as `mmblob://{thumb|preview|orig}/{hash}` (PRD §6.5).
/// On Windows the webview sees this as `http://mmblob.localhost/{kind}/{hash}`.
pub fn handle(ctx: UriSchemeContext<'_, Wry>, request: Request<Vec<u8>>, responder: UriSchemeResponder) {
    let app = ctx.app_handle().clone();
    // File reads run on the runtime's pooled blocking threads instead of a fresh OS thread
    // per request (a grid of thumbnails fires dozens of requests at once).
    tauri::async_runtime::spawn_blocking(move || responder.respond(respond(&app, request.uri().path())));
}

fn respond(app: &AppHandle, path: &str) -> Response<Vec<u8>> {
    respond_from_store(&BlobStore::new(&app.state::<AppState>().paths), path)
}

fn respond_from_store(blobs: &BlobStore, path: &str) -> Response<Vec<u8>> {
    let not_found = || Response::builder().status(StatusCode::NOT_FOUND).body(Vec::new()).unwrap();
    let mut parts = path.trim_start_matches('/').splitn(2, '/');
    let (Some(kind), Some(hash)) = (parts.next(), parts.next()) else { return not_found() };
    if !is_valid_hash(hash) {
        return not_found();
    }

    let candidates = match kind {
        // Lists stay bounded to a static 256px thumbnail; animation is for the editor/preview.
        "thumb" => vec![(blobs.thumb(hash), "image/webp")],
        // Copied image files have no stored original, so fall back to the preview.
        "orig" => vec![(blobs.gif(hash), "image/gif"), (blobs.original(hash), "image/png"), (blobs.preview(hash), "image/webp")],
        "preview" => vec![(blobs.gif(hash), "image/gif"), (blobs.preview(hash), "image/webp")],
        _ => return not_found(),
    };
    for (file, mime) in candidates {
        if let Ok(bytes) = read_image(&file) {
            return Response::builder()
                .header(header::CONTENT_TYPE, mime)
                // Clipboard captures must not outlive their deletion in WebView2's disk cache;
                // the local read is cheap (PRD-0.2 E-03).
                .header(header::CACHE_CONTROL, "no-store")
                .body(bytes)
                .unwrap();
        }
    }
    not_found()
}

fn read_image(path: &std::path::Path) -> std::io::Result<Vec<u8>> {
    let file = std::fs::File::open(path)?;
    if file.metadata()?.len() > crate::imaging::MAX_IMAGE_BYTES as u64 {
        return Err(std::io::Error::other("stored image exceeds limit"));
    }
    let mut bytes = Vec::new();
    file.take(crate::imaging::MAX_IMAGE_BYTES as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > crate::imaging::MAX_IMAGE_BYTES {
        return Err(std::io::Error::other("stored image exceeds limit"));
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gif_originals_animate_but_list_thumbnails_use_bounded_static_derivatives() {
        let dir = tempfile::tempdir().unwrap();
        let paths = crate::paths::AppPaths::at(dir.path().to_path_buf()); paths.ensure().unwrap();
        let store = BlobStore::new(&paths);
        let gif = crate::imaging::test_gif(&[[255, 0, 0, 255], [0, 255, 0, 255]]);
        let pixels = crate::imaging::decode(&gif).unwrap();
        let hash = crate::imaging::content_hash(&gif, &pixels);
        store.put_original(&hash, &crate::imaging::encode_png(&pixels).unwrap()).unwrap();
        store.put_gif(&hash, &gif).unwrap();
        store.put_derivatives(&hash, &pixels).unwrap();
        let thumb = respond_from_store(&store, &format!("/thumb/{hash}"));
        assert_eq!(thumb.headers()[header::CONTENT_TYPE], "image/webp");
        assert_eq!(thumb.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(thumb.body(), &std::fs::read(store.thumb(&hash)).unwrap());
        for kind in ["orig", "preview"] {
            let response = respond_from_store(&store, &format!("/{kind}/{hash}"));
            assert_eq!(response.headers()[header::CONTENT_TYPE], "image/gif");
            assert_eq!(response.body(), &gif);
        }
        std::fs::File::create(store.gif(&hash)).unwrap().set_len(crate::imaging::MAX_IMAGE_BYTES as u64 + 1).unwrap();
        assert!(read_image(&store.gif(&hash)).is_err());
        assert_eq!(respond_from_store(&store, &format!("/orig/{hash}")).headers()[header::CONTENT_TYPE], "image/png");
    }
}
