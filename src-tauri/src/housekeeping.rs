//! Removes files the app leaves behind on purpose for a short while (PRD-0.2 A-09): image
//! copies made for "paste as file" and restore previews abandoned by a restart.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use crate::paths::AppPaths;

/// Another app may read a pasted file lazily (mail attachment, chat upload), so copies stay
/// for a day before startup removes them.
const PASTE_COPY_AGE: Duration = Duration::from_secs(24 * 60 * 60);
const RESTORE_PREVIEW_AGE: Duration = Duration::from_secs(60 * 60);
const PASTE_COPY_PREFIX: &str = "clip-";
pub const RESTORE_PREVIEW_PREFIX: &str = "restore-preview-";
pub const RESTORE_PREVIEW_DB: &str = "restore-preview.db";

pub fn paste_copy_dir() -> PathBuf {
    std::env::temp_dir().join("PebbleNote")
}

pub fn paste_copy_path(hash: &str, ext: &str) -> PathBuf {
    paste_copy_dir().join(format!("{PASTE_COPY_PREFIX}{hash}.{ext}"))
}

/// Startup sweep; failures are logged and never block startup.
pub fn startup(paths: &AppPaths) {
    let now = SystemTime::now();
    let copies = remove_paste_copies(&paste_copy_dir(), now, PASTE_COPY_AGE);
    let previews = remove_restore_previews(&paths.root, now, RESTORE_PREVIEW_AGE);
    if copies + previews > 0 {
        log::info!("housekeeping: {copies} paste copies, {previews} restore previews removed");
    }
}

/// "Clear all history" also removes every paste copy, whatever its age.
pub fn clear_paste_copies() -> usize {
    remove_paste_copies(&paste_copy_dir(), SystemTime::now(), Duration::ZERO)
}

fn older_than(path: &Path, now: SystemTime, age: Duration) -> bool {
    std::fs::symlink_metadata(path)
        .and_then(|m| m.modified())
        .is_ok_and(|modified| now.duration_since(modified).is_ok_and(|elapsed| elapsed >= age))
}

fn remove_paste_copies(dir: &Path, now: SystemTime, age: Duration) -> usize {
    let Ok(entries) = std::fs::read_dir(dir) else { return 0 };
    let mut removed = 0;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let ours = name.starts_with(PASTE_COPY_PREFIX) && (name.ends_with(".png") || name.ends_with(".gif"));
        if ours && entry.file_type().is_ok_and(|t| t.is_file()) && older_than(&entry.path(), now, age) {
            match std::fs::remove_file(entry.path()) {
                Ok(()) => removed += 1,
                Err(e) => log::warn!("housekeeping: paste copy kept: {e}"),
            }
        }
    }
    removed
}

/// A restore preview directory holds only the preview database (and its SQLite side files).
/// Older builds used tempfile's default `.tmp` prefix, so those are recognized by content.
fn remove_restore_previews(root: &Path, now: SystemTime, age: Duration) -> usize {
    let Ok(entries) = std::fs::read_dir(root) else { return 0 };
    let mut removed = 0;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !(name.starts_with(RESTORE_PREVIEW_PREFIX) || name.starts_with(".tmp")) || !entry.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        let dir = entry.path();
        let Ok(children) = std::fs::read_dir(&dir) else { continue };
        let only_preview = children.flatten().all(|child| {
            let child = child.file_name().to_string_lossy().into_owned();
            child == RESTORE_PREVIEW_DB || child == format!("{RESTORE_PREVIEW_DB}-wal") || child == format!("{RESTORE_PREVIEW_DB}-shm")
        });
        if only_preview && older_than(&dir, now, age) {
            match std::fs::remove_dir_all(&dir) {
                Ok(()) => removed += 1,
                Err(e) => log::warn!("housekeeping: restore preview kept: {e}"),
            }
        }
    }
    removed
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn removes_only_old_paste_copies() {
        let dir = tempfile::tempdir().unwrap();
        let ours = dir.path().join("clip-abc.png");
        let other = dir.path().join("notes.png");
        std::fs::write(&ours, b"png").unwrap();
        std::fs::write(&other, b"png").unwrap();
        let now = SystemTime::now();
        assert_eq!(remove_paste_copies(dir.path(), now, PASTE_COPY_AGE), 0, "fresh copies stay");
        assert_eq!(remove_paste_copies(dir.path(), now + PASTE_COPY_AGE + Duration::from_secs(1), PASTE_COPY_AGE), 1);
        assert!(!ours.exists() && other.exists(), "files that are not paste copies are never touched");
    }

    #[test]
    fn removes_abandoned_restore_previews_but_not_other_folders() {
        let root = tempfile::tempdir().unwrap();
        let legacy = root.path().join(".tmpAbC123");
        let named = root.path().join("restore-preview-xyz");
        let foreign = root.path().join(".tmpOther");
        for dir in [&legacy, &named, &foreign] { std::fs::create_dir(dir).unwrap(); }
        std::fs::write(legacy.join(RESTORE_PREVIEW_DB), b"db").unwrap();
        std::fs::write(named.join(RESTORE_PREVIEW_DB), b"db").unwrap();
        std::fs::write(named.join("restore-preview.db-wal"), b"wal").unwrap();
        std::fs::write(foreign.join("something-else.txt"), b"keep").unwrap();
        let later = SystemTime::now() + RESTORE_PREVIEW_AGE + Duration::from_secs(1);
        assert_eq!(remove_restore_previews(root.path(), SystemTime::now(), RESTORE_PREVIEW_AGE), 0, "a preview in use is young");
        assert_eq!(remove_restore_previews(root.path(), later, RESTORE_PREVIEW_AGE), 2);
        assert!(!legacy.exists() && !named.exists() && foreign.exists());
    }
}
