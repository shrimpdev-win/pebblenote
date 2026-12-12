//! Validation-only document-cost experiment; no lazy creation or product behavior claim.
use std::borrow::Cow;
use std::ffi::OsStr;
use std::sync::OnceLock;
use tauri::http::{Request, Response, StatusCode, header};
use crate::error::{AppError, AppResult};

const KEY: &str = "PEBBLENOTE_VALIDATION_BARE_FLYOUT";
static ENABLED: OnceLock<bool> = OnceLock::new();
const HTML: &[u8] = br#"<!doctype html><html lang="en"><head><meta charset="utf-8"><title>PebbleNote validation bare flyout</title></head><body data-pebblenote-validation="bare-flyout-v1"></body></html>"#;

fn parse(value: Option<&OsStr>) -> AppResult<bool> {
    match value {
        None => Ok(false),
        Some(value) if value == OsStr::new("1") => Ok(true),
        _ => Err(AppError::Other(format!("{KEY} must be absent or exactly 1"))),
    }
}

pub fn initialize() -> AppResult<()> {
    let enabled = parse(std::env::var_os(KEY).as_deref())?;
    ENABLED.set(enabled).map_err(|_| AppError::Other("bare flyout validation already initialized".into()))?;
    super::record("validation_flyout_document_mode", serde_json::json!({"bare":enabled}));
    Ok(())
}

pub fn enabled() -> bool { ENABLED.get().copied().unwrap_or(false) }

fn app_document(uri: &tauri::http::Uri) -> bool {
    let local = matches!((uri.scheme_str(), uri.host()),
        (Some("tauri"), Some("localhost"))
        | (Some("http" | "https"), Some("tauri.localhost")));
    local && uri.port_u16().is_none() && matches!(uri.path(), "/" | "/index.html")
}

pub fn response(request: Request<Vec<u8>>, response: &mut Response<Cow<'static, [u8]>>) {
    if request.method() != tauri::http::Method::GET || !app_document(request.uri())
        || response.status() != StatusCode::OK
        || !response.headers().get(header::CONTENT_TYPE).and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.starts_with("text/html")) { return; }
    // Preserve the app origin, CSP and Tauri initialization scripts. No React,
    // CSS, module imports or inline application JavaScript are in this document.
    *response.body_mut() = Cow::Borrowed(HTML);
    // These validators/encodings/range descriptors belonged to the replaced body.
    // Keep configured security/CSP/CORS/cache policy headers unchanged.
    for name in ["content-length", "content-encoding", "etag", "last-modified",
        "content-range", "accept-ranges", "content-md5", "digest"] {
        response.headers_mut().remove(name);
    }
    response.headers_mut().insert(header::CONTENT_TYPE, header::HeaderValue::from_static("text/html; charset=utf-8"));
    super::record("validation_bare_flyout_document", serde_json::json!({"path":request.uri().path(),"bytes":HTML.len()}));
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn mode_is_explicit_and_never_changes_process_environment() {
        assert!(!parse(None).unwrap());
        assert!(parse(Some(OsStr::new("1"))).unwrap());
        for value in ["", "0", "true", " 1"] { assert!(parse(Some(OsStr::new(value))).is_err()); }
    }
    #[test]
    fn only_the_local_root_document_is_selected() {
        for value in ["tauri://localhost/", "tauri://localhost/index.html", "http://tauri.localhost/index.html", "https://tauri.localhost/"] {
            assert!(app_document(&value.parse().unwrap()));
        }
        for value in ["http://localhost:1420/", "http://tauri.localhost:1420/index.html", "https://example.com/index.html", "tauri://other/index.html", "tauri://localhost/assets/app.js", "tauri://localhost/note.html"] {
            assert!(!app_document(&value.parse().unwrap()));
        }
    }
    #[test]
    fn replacement_preserves_security_but_not_old_body_headers() {
        let request = Request::builder().uri("tauri://localhost/index.html").body(Vec::new()).unwrap();
        let mut original: Response<Cow<'static, [u8]>> = Response::builder()
            .header(header::CONTENT_TYPE, "text/html")
            .header("content-security-policy", "default-src 'self'")
            .header("access-control-allow-origin", "http://tauri.localhost")
            .header("content-length", "999").header("content-encoding", "gzip")
            .header("etag", "old").header("last-modified", "old")
            .header("content-range", "bytes 0-998/999").header("accept-ranges", "bytes")
            .body(Cow::Borrowed(b"old asset" as &[u8])).unwrap();
        response(request, &mut original);
        assert_eq!(original.body().as_ref(), HTML);
        assert_eq!(original.headers()["content-security-policy"], "default-src 'self'");
        assert_eq!(original.headers()["access-control-allow-origin"], "http://tauri.localhost");
        for key in ["content-length", "content-encoding", "etag", "last-modified", "content-range", "accept-ranges"] {
            assert!(!original.headers().contains_key(key));
        }
        for (method, status, content_type) in [("HEAD", 200, "text/html"), ("GET", 404, "text/html"), ("GET", 200, "text/plain")] {
            let request = Request::builder().method(method).uri("tauri://localhost/index.html").body(Vec::new()).unwrap();
            let mut original: Response<Cow<'static, [u8]>> = Response::builder().status(status)
                .header(header::CONTENT_TYPE, content_type).body(Cow::Borrowed(b"unchanged" as &[u8])).unwrap();
            response(request, &mut original);
            assert_eq!(original.body().as_ref(), b"unchanged");
        }
    }
}
