//! Filesystem primitives for startup recovery. Never use a live user profile in tests.
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use crate::error::{AppError, AppResult};

static NEXT_FILE: AtomicU64 = AtomicU64::new(0);

pub fn unique_path(parent: &Path, stem: &str, extension: &str) -> PathBuf {
    loop {
        let sequence = NEXT_FILE.fetch_add(1, Ordering::Relaxed);
        let path = parent.join(format!(".{stem}-{}-{}-{sequence}.{extension}", std::process::id(), crate::db::now_ms()));
        if !path.exists() { return path; }
    }
}

/// Publish a fully written file. A failed write/rename leaves the previous target intact.
pub fn atomic_write(path: &Path, bytes: &[u8]) -> AppResult<()> {
    let parent = path.parent().ok_or_else(|| AppError::Other("missing parent directory".into()))?;
    std::fs::create_dir_all(parent)?;
    let temporary = unique_path(parent, "write", "tmp");
    let result = (|| {
        let mut file = OpenOptions::new().write(true).create_new(true).open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&temporary, path)?;
        Ok(())
    })();
    if result.is_err() { let _ = std::fs::remove_file(&temporary); }
    result
}

pub fn remove_if_exists(path: &Path) -> AppResult<()> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}

/// Held for the entire process lifetime, after Tauri's argument forwarding has run.
/// OS ownership is released even after a crash; a leftover filename is not a stale lock.
pub struct ProfileLock { _file: File }

impl ProfileLock {
    pub fn acquire(root: &Path) -> AppResult<Self> {
        std::fs::create_dir_all(root)?;
        let mut options = OpenOptions::new();
        options.read(true).write(true).create(true).truncate(false);
        #[cfg(windows)] {
            use std::os::windows::fs::OpenOptionsExt;
            options.share_mode(0);
        }
        let file = options.open(root.join("profile.lock")).map_err(|e| AppError::Other(format!(
            "Cannot exclusively open data folder {}. Close other PebbleNote processes and retry: {e}", root.display()
        )))?;
        #[cfg(not(windows))]
        file.try_lock().map_err(|e| AppError::Other(format!("Data folder is already in use: {e}")))?;
        Ok(Self { _file: file })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_ownership_is_exclusive_and_released() {
        let dir = tempfile::tempdir().unwrap();
        let owner = ProfileLock::acquire(dir.path()).unwrap();
        assert!(ProfileLock::acquire(dir.path()).is_err());
        drop(owner);
        assert!(ProfileLock::acquire(dir.path()).is_ok());
    }

    #[cfg(windows)]
    #[test]
    fn failed_atomic_publication_preserves_previous_bytes() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        atomic_write(&path, b"previous").unwrap();
        let lock = OpenOptions::new().read(true).share_mode(0).open(&path).unwrap();
        assert!(atomic_write(&path, b"replacement").is_err());
        drop(lock);
        assert_eq!(std::fs::read(path).unwrap(), b"previous");
    }
}
