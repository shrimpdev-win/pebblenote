//! Support information the user can copy and send (PRD-0.2 A-08). It describes the app and
//! its state only: no clip or note content, no window titles, and the profile path without
//! the Windows user name.

use tauri::{AppHandle, Manager};

use crate::clipboard::health::CaptureHealthSnapshot;
use crate::db::{clips, settings};
use crate::error::AppResult;
use crate::state::AppState;

pub struct Facts {
    pub version: String,
    pub os: Option<(u32, u32, u32)>,
    pub webview: Option<String>,
    pub packaged: Option<bool>,
    pub language: String,
    pub data_dir: String,
    pub capture_paused: bool,
    pub capture_images: bool,
    pub retention_days: u32,
    pub max_items: u32,
    pub excluded_apps: usize,
    pub clips: i64,
    pub notes: (i64, i64, i64, i64),
    pub health: CaptureHealthSnapshot,
}

pub fn collect(app: &AppHandle) -> AppResult<Facts> {
    let state = app.state::<AppState>();
    let conn = state.pool.get()?;
    let notes = note_counts(&conn)?;
    Ok(Facts {
        version: app.package_info().version.to_string(),
        os: crate::panels::os_version(),
        webview: tauri::webview_version().ok(),
        packaged: crate::msix::is_packaged().ok(),
        language: crate::i18n::current().code().to_string(),
        data_dir: mask_profile(&state.paths.root.display().to_string()),
        capture_paused: state.is_capture_paused(),
        capture_images: state.capture_images(),
        retention_days: settings::get_or(&conn, settings::RETENTION_DAYS, settings::DEFAULT_RETENTION_DAYS)?,
        max_items: settings::get_or(&conn, settings::MAX_ITEMS, settings::DEFAULT_MAX_ITEMS)?,
        excluded_apps: settings::excluded_apps(&conn)?.len(),
        clips: clips::count(&conn)?,
        notes,
        health: state.capture_health(),
    })
}

/// (active, attached to the desktop, hidden, in trash).
fn note_counts(conn: &r2d2_sqlite::rusqlite::Connection) -> AppResult<(i64, i64, i64, i64)> {
    Ok(conn.query_row(
        "SELECT count(*) FILTER (WHERE deleted_at IS NULL),
                count(*) FILTER (WHERE deleted_at IS NULL AND desk = 1),
                count(*) FILTER (WHERE deleted_at IS NULL AND visible = 0),
                count(*) FILTER (WHERE deleted_at IS NOT NULL)
         FROM notes",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    )?)
}

/// `C:\Users\name\AppData\Roaming\PebbleNote` → `%APPDATA%\PebbleNote`.
fn mask_profile(path: &str) -> String {
    for var in ["APPDATA", "LOCALAPPDATA", "USERPROFILE"] {
        if let Some(prefix) = std::env::var_os(var).map(|v| v.to_string_lossy().into_owned()).filter(|v| !v.is_empty())
            && path.to_ascii_lowercase().starts_with(&prefix.to_ascii_lowercase()) {
                return format!("%{var}%{}", &path[prefix.len()..]);
            }
    }
    path.to_string()
}

pub fn format(f: &Facts) -> String {
    let os = f.os.map_or("unknown".into(), |(major, minor, build)| format!("Windows {major}.{minor}.{build}"));
    let (notes, desk, hidden, trash) = f.notes;
    let h = &f.health;
    format!(
        "PebbleNote diagnostics (no clip or note content)\n\
         version: {}\n\
         os: {os}\n\
         webview2: {}\n\
         packaged: {}\n\
         language: {}\n\
         data: {}\n\
         capture: paused={} images={} retention_days={} max_items={} excluded_apps={}\n\
         counts: clips={} notes={notes} desk={desk} hidden={hidden} trash={trash}\n\
         health: running={} queued={}/{} bytes={}/{} skipped={} failed={} restarts={} last_success={} last_error={}\n",
        f.version,
        f.webview.as_deref().unwrap_or("unknown"),
        f.packaged.map_or("unknown".into(), |p| p.to_string()),
        f.language,
        f.data_dir,
        f.capture_paused, f.capture_images, f.retention_days, f.max_items, f.excluded_apps,
        f.clips,
        h.worker_running, h.queued_items, h.max_queued_items, h.queued_bytes, h.max_queued_bytes,
        h.skipped_count, h.failed_count, h.worker_restarts,
        h.last_success_at.map_or("-".into(), |t| t.to_string()),
        h.last_error_code.as_deref().unwrap_or("-"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn note_counts_split_by_state() {
        let mut conn = r2d2_sqlite::rusqlite::Connection::open_in_memory().unwrap();
        crate::db::migrations::run(&mut conn).unwrap();
        for _ in 0..3 { crate::db::notes::create(&conn, &crate::db::notes::NewNote { at: 1, ..Default::default() }).unwrap(); }
        conn.execute("UPDATE notes SET desk = 1 WHERE id = 1", []).unwrap();
        conn.execute("UPDATE notes SET visible = 0 WHERE id = 2", []).unwrap();
        conn.execute("UPDATE notes SET deleted_at = 5 WHERE id = 3", []).unwrap();
        assert_eq!(note_counts(&conn).unwrap(), (2, 1, 1, 1));
    }

    #[test]
    fn report_has_no_user_name_and_lists_state() {
        let facts = Facts {
            version: "0.2.0".into(), os: Some((10, 0, 19045)), webview: Some("130.0".into()), packaged: Some(false),
            language: "ko".into(), data_dir: mask_profile(&format!("{}\\PebbleNote", std::env::var("APPDATA").unwrap_or_default())),
            capture_paused: false, capture_images: true, retention_days: 30, max_items: 1000, excluded_apps: 4,
            clips: 12, notes: (5, 1, 2, 0), health: CaptureHealthSnapshot::default(),
        };
        let text = format(&facts);
        assert!(text.contains("version: 0.2.0") && text.contains("Windows 10.0.19045") && text.contains("clips=12 notes=5 desk=1"));
        if std::env::var("APPDATA").is_ok() {
            assert!(text.contains("data: %APPDATA%\\PebbleNote"), "{text}");
            if let Ok(user) = std::env::var("USERNAME") { assert!(!text.contains(&format!("\\{user}\\"))); }
        }
    }
}
