use std::sync::RwLock;
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU64, Ordering};

use crate::db::{Pool, settings};
use crate::paths::AppPaths;
use crate::clipboard::health::{CaptureHealth, CaptureHealthSnapshot};

pub struct AppState {
    pub pool: Pool,
    pub paths: AppPaths,
    pub capture_health: CaptureHealth,
    pub history_epoch: crate::clipboard::HistoryEpoch,
    capture_paused: AtomicBool,
    capture_images: AtomicBool,
    excluded_apps: RwLock<Vec<String>>,
    app_rules: RwLock<Vec<settings::AppRule>>,
    /// Clipboard sequence-number range `(before, after]` covered by our own last write,
    /// packed as `before << 32 | after` (PRD F2-9). A range rather than a single value,
    /// because emptying and each format set can bump the number. A private clipboard marker
    /// separately covers format synthesis after the lock is released.
    self_write_seq: AtomicU64,
    self_write_token: AtomicU64,
    /// HWND that was active before the flyout opened; paste target (PRD F3-7).
    paste_target: AtomicIsize,
}

impl AppState {
    pub fn new(pool: Pool, paths: AppPaths) -> Self {
        let (capture_images, excluded_apps, app_rules) = match pool.get() {
            Ok(conn) => {
                let capture_images = settings::get_or(&conn, settings::CAPTURE_IMAGES, true).unwrap_or(true);
                let excluded = settings::excluded_apps(&conn).unwrap_or_else(|_| {
                    settings::DEFAULT_EXCLUDED_APPS.iter().map(|s| (*s).to_string()).collect()
                });
                let rules = settings::app_rules(&conn).unwrap_or_else(|_| {
                    excluded
                        .iter()
                        .map(|exe| settings::AppRule {
                            exe: exe.clone(),
                            exclude: true,
                            auto_tag_ids: Vec::new(),
                        })
                        .collect()
                });
                (capture_images, excluded, rules)
            }
            Err(_) => {
                let excluded: Vec<String> = settings::DEFAULT_EXCLUDED_APPS.iter().map(|s| (*s).to_string()).collect();
                let rules = excluded
                    .iter()
                    .map(|exe| settings::AppRule {
                        exe: exe.clone(),
                        exclude: true,
                        auto_tag_ids: Vec::new(),
                    })
                    .collect();
                (true, excluded, rules)
            }
        };
        Self {
            pool,
            paths,
            capture_health: CaptureHealth::default(),
            history_epoch: Default::default(),
            capture_paused: AtomicBool::new(false),
            capture_images: AtomicBool::new(capture_images),
            excluded_apps: RwLock::new(excluded_apps),
            app_rules: RwLock::new(app_rules),
            self_write_seq: AtomicU64::new(0),
            self_write_token: AtomicU64::new(0),
            paste_target: AtomicIsize::new(0),
        }
    }

    pub fn is_capture_paused(&self) -> bool {
        self.capture_paused.load(Ordering::Relaxed)
    }

    pub fn capture_images(&self) -> bool {
        self.capture_images.load(Ordering::Relaxed)
    }

    pub fn set_capture_images(&self, enabled: bool) {
        self.capture_images.store(enabled, Ordering::Relaxed);
    }

    /// Evaluates a read-only predicate against the cached exclusion list without cloning it.
    /// Returns `None` if the lock is poisoned so callers fail closed.
    pub fn with_excluded_apps<T>(&self, check: impl FnOnce(&[String]) -> T) -> Option<T> {
        self.excluded_apps.read().ok().map(|list| check(&list))
    }

    /// Evaluates the latest exclusion policy for `source` without cloning the list.
    /// Fails closed (`privacy_policy_unavailable`) when the lock is poisoned.
    pub fn exclusion_skip_reason(&self, source: &crate::clipboard::source::SourceApp) -> Option<&'static str> {
        self.with_excluded_apps(|list| source.exclusion_skip_reason(list))
            .unwrap_or(Some("privacy_policy_unavailable"))
    }

    #[cfg(test)]
    pub fn is_app_excluded(&self, check: impl FnOnce(&[String]) -> bool) -> bool {
        self.with_excluded_apps(check).unwrap_or(true)
    }

    #[cfg(test)]
    pub(crate) fn poison_excluded_apps_for_test(&self) {
        let result = std::thread::scope(|scope| {
            scope.spawn(|| {
                let _guard = self.excluded_apps.write().unwrap();
                panic!("synthetic policy lock poison");
            }).join()
        });
        assert!(result.is_err() && self.excluded_apps.is_poisoned());
    }

    pub fn capture_health(&self) -> CaptureHealthSnapshot { self.capture_health.snapshot() }

    pub fn capture_policy(&self) -> CapturePolicy {
        CapturePolicy {
            paused: self.is_capture_paused(),
            images: self.capture_images(),
            // A poisoned privacy policy must fail closed, never silently become an empty list.
            excluded: self.excluded_apps.read().ok().map(|list| list.clone()),
        }
    }

    pub fn set_excluded_apps(&self, apps: Vec<String>) {
        if let Ok(mut guard) = self.excluded_apps.write() {
            *guard = apps;
        }
    }

    pub fn set_app_rules(&self, rules: Vec<settings::AppRule>) {
        if let Ok(mut guard) = self.app_rules.write() {
            *guard = rules;
        }
    }

    /// Returns auto-tag IDs configured for the capture's confirmed owner executable.
    /// Ownerless clips are never attributed to the foreground app.
    pub fn auto_tag_ids_for_source(&self, source: &crate::clipboard::source::SourceApp) -> Vec<i64> {
        let Some(exe) = source.exe.as_deref() else {
            return Vec::new();
        };
        let Ok(guard) = self.app_rules.read() else {
            return Vec::new();
        };
        guard
            .iter()
            .find(|rule| !rule.exclude && crate::exclusions::same_exe_name(&rule.exe, exe))
            .map(|rule| rule.auto_tag_ids.clone())
            .unwrap_or_default()
    }

    pub fn is_self_write(&self, seq: u32) -> bool {
        in_write_range(self.self_write_seq.load(Ordering::Relaxed), seq)
    }

    /// Records our own write: `before` is the sequence number read while we held the clipboard
    /// open (before changing it), `after` also while the same lock is held.
    pub fn mark_self_write(&self, before: u32, after: u32) {
        self.self_write_seq.store(u64::from(before) << 32 | u64::from(after), Ordering::Relaxed);
    }

    pub fn next_self_write_marker(&self) -> [u8; 12] {
        let token = self.self_write_token.fetch_add(1, Ordering::Relaxed).wrapping_add(1);
        let mut marker = [0; 12];
        marker[..4].copy_from_slice(&std::process::id().to_le_bytes());
        marker[4..].copy_from_slice(&token.to_le_bytes());
        marker
    }

    pub fn is_self_write_marker(&self, marker: &[u8]) -> bool {
        let token = self.self_write_token.load(Ordering::Relaxed);
        token != 0 && marker.len() == 12 && marker[..4] == std::process::id().to_le_bytes()
            && marker[4..] == token.to_le_bytes()
    }

    pub fn set_paste_target(&self, hwnd: isize) {
        self.paste_target.store(hwnd, Ordering::Relaxed);
    }

    pub fn paste_target(&self) -> isize {
        self.paste_target.load(Ordering::Relaxed)
    }

    pub fn set_capture_paused(&self, paused: bool) {
        self.capture_paused.store(paused, Ordering::Relaxed);
    }
}

pub struct CapturePolicy {
    pub paused: bool,
    pub images: bool,
    pub excluded: Option<Vec<String>>,
}


/// Wrap-safe `before < seq <= after` for a range packed as `before << 32 | after`.
fn in_write_range(packed: u64, seq: u32) -> bool {
    let (before, after) = ((packed >> 32) as u32, packed as u32);
    let offset = seq.wrapping_sub(before);
    seq != 0 && offset != 0 && offset <= after.wrapping_sub(before)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;

    fn pack(before: u32, after: u32) -> u64 {
        u64::from(before) << 32 | u64::from(after)
    }

    #[test]
    fn self_write_range() {
        let m = pack(10, 13);
        assert!(!in_write_range(m, 10) && in_write_range(m, 11) && in_write_range(m, 13) && !in_write_range(m, 14));
        let wrap = pack(u32::MAX - 1, 2);
        assert!(in_write_range(wrap, u32::MAX) && in_write_range(wrap, 2) && !in_write_range(wrap, 3));
        assert!(!in_write_range(0, 0) && !in_write_range(0, 5));
    }

    #[test]
    fn caches_capture_settings_from_db_and_updates() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().to_path_buf());
        paths.ensure().unwrap();
        let pool = db::open(&paths.db).unwrap();
        {
            let conn = pool.get().unwrap();
            settings::set(&conn, settings::CAPTURE_IMAGES, &false).unwrap();
            settings::set(&conn, settings::EXCLUDED_APPS, &vec!["Custom.exe".to_string()]).unwrap();
        }
        let state = AppState::new(pool, paths);
        assert!(!state.capture_images());
        assert!(state.is_app_excluded(|apps| apps == ["Custom.exe"]));

        state.set_capture_images(true);
        state.set_excluded_apps(vec!["Other.exe".to_string()]);
        assert!(state.capture_images());
        assert!(state.is_app_excluded(|apps| apps == ["Other.exe"]));

        let marker = state.next_self_write_marker();
        assert!(state.is_self_write_marker(&marker));
        let latest = state.next_self_write_marker();
        assert!(!state.is_self_write_marker(&marker));
        assert!(state.is_self_write_marker(&latest));
        state.mark_self_write(10, 13);
        assert!(!state.is_self_write(14)); // external generation after releasing our lock
    }

    #[test]
    fn exclusion_skip_reason_uses_live_policy_without_cloning_and_fails_closed_on_poison() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().to_path_buf());
        paths.ensure().unwrap();
        let pool = db::open(&paths.db).unwrap();
        let state = AppState::new(pool, paths);
        state.set_excluded_apps(vec!["  ÜApp.EXE  ".to_string()]);

        let matched = crate::clipboard::source::SourceApp { exe: Some("üapp.exe".into()), ..Default::default() };
        let allowed = crate::clipboard::source::SourceApp { exe: Some("notes.exe".into()), ..Default::default() };
        let unknown = crate::clipboard::source::SourceApp::default();

        assert_eq!(state.exclusion_skip_reason(&matched), Some("excluded_app"));
        assert_eq!(state.exclusion_skip_reason(&allowed), None);
        assert_eq!(state.exclusion_skip_reason(&unknown), Some("source_unavailable"));

        state.set_excluded_apps(Vec::new());
        assert_eq!(state.exclusion_skip_reason(&unknown), None);

        state.poison_excluded_apps_for_test();
        assert_eq!(state.exclusion_skip_reason(&allowed), Some("privacy_policy_unavailable"));
        assert!(state.is_app_excluded(|_| false));
        assert!(state.capture_policy().excluded.is_none());
    }
}
