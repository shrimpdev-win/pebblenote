//! Coordinates reference creation and garbage collection within the profile owner.
use std::sync::{LazyLock, Mutex, MutexGuard};

static STORAGE: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

/// Acquire once around a complete storage operation, never from nested BlobStore methods.
pub fn lock() -> MutexGuard<'static, ()> {
    STORAGE.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}
