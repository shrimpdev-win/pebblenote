//! Bounded capture accounting. Leases include the item currently being processed.
use std::sync::{Arc, Mutex};

use serde::Serialize;

pub const MAX_CAPTURE_ITEMS: usize = 32;
pub const MAX_CAPTURE_BYTES: usize = 64 * 1024 * 1024;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureHealthSnapshot {
    pub queued_items: usize,
    pub queued_bytes: usize,
    pub max_queued_items: usize,
    pub max_queued_bytes: usize,
    pub skipped_count: u64,
    pub failed_count: u64,
    pub worker_restarts: u64,
    pub last_success_at: Option<i64>,
    pub last_error_code: Option<String>,
    pub worker_running: bool,
}

impl Default for CaptureHealthSnapshot {
    fn default() -> Self {
        Self {
            queued_items: 0, queued_bytes: 0,
            max_queued_items: MAX_CAPTURE_ITEMS, max_queued_bytes: MAX_CAPTURE_BYTES,
            skipped_count: 0, failed_count: 0, worker_restarts: 0,
            last_success_at: None, last_error_code: None, worker_running: false,
        }
    }
}

#[derive(Clone, Default)]
pub struct CaptureHealth(Arc<Mutex<CaptureHealthSnapshot>>);

impl CaptureHealth {
    fn change<T>(&self, f: impl FnOnce(&mut CaptureHealthSnapshot) -> T) -> T {
        f(&mut self.0.lock().unwrap_or_else(|e| e.into_inner()))
    }

    pub fn snapshot(&self) -> CaptureHealthSnapshot { self.change(|s| s.clone()) }

    /// Drop the newest capture on overload; existing accepted work stays ordered.
    pub fn reserve(&self, bytes: usize) -> Option<CaptureLease> {
        self.change(|s| {
            if s.queued_items >= MAX_CAPTURE_ITEMS || bytes > MAX_CAPTURE_BYTES.saturating_sub(s.queued_bytes) {
                s.skipped_count += 1;
                s.last_error_code = Some("queue_overloaded".into());
                return None;
            }
            s.queued_items += 1;
            s.queued_bytes += bytes;
            Some(CaptureLease { health: self.clone(), bytes })
        })
    }

    pub fn skipped(&self, code: &'static str) {
        self.change(|s| { s.skipped_count += 1; s.last_error_code = Some(code.into()); });
    }

    pub fn failed(&self, code: &'static str) {
        self.change(|s| { s.failed_count += 1; s.last_error_code = Some(code.into()); });
    }

    pub fn succeeded(&self, at: i64) { self.change(|s| s.last_success_at = Some(at)); }
    pub fn running(&self, running: bool) { self.change(|s| s.worker_running = running); }
    pub fn recovered(&self) {
        self.change(|s| { s.worker_restarts += 1; s.failed_count += 1; s.last_error_code = Some("worker_panicked".into()); });
    }
}

pub struct CaptureLease { health: CaptureHealth, bytes: usize }

impl Drop for CaptureLease {
    fn drop(&mut self) {
        self.health.change(|s| { s.queued_items -= 1; s.queued_bytes -= self.bytes; });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn byte_budget_includes_inflight_and_releases_after_failure() {
        let health = CaptureHealth::default();
        let first = health.reserve(MAX_CAPTURE_BYTES).unwrap();
        assert!(health.reserve(1).is_none());
        assert_eq!(health.snapshot().queued_bytes, MAX_CAPTURE_BYTES);
        drop(first);
        let _next = health.reserve(MAX_CAPTURE_BYTES).unwrap();
        assert_eq!(health.snapshot().skipped_count, 1);
    }

    #[test]
    fn item_budget_and_parallel_reservations_never_exceed_limits() {
        let health = CaptureHealth::default();
        let leases: Vec<_> = (0..MAX_CAPTURE_ITEMS).map(|_| health.reserve(1).unwrap()).collect();
        assert!(health.reserve(0).is_none());
        drop(leases);
        std::thread::scope(|scope| {
            for _ in 0..8 {
                let health = health.clone();
                scope.spawn(move || {
                    for _ in 0..200 {
                        let _lease = health.reserve(16 * 1024 * 1024);
                        let s = health.snapshot();
                        assert!(s.queued_items <= MAX_CAPTURE_ITEMS && s.queued_bytes <= MAX_CAPTURE_BYTES);
                    }
                });
            }
        });
        assert_eq!(health.snapshot().queued_bytes, 0);
        assert_eq!(health.snapshot().queued_items, 0);
    }
}
