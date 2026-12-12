//! Read-only, best-effort sizes of files inside the application's data directory.
//!
//! Bytes are logical file lengths, not allocated disk space. Each file path is visited once;
//! database references are never read, while separate copies count separately. WebView2 data
//! lives outside this root and is excluded. No database connection or storage lock is acquired.
//!
//! Reparse points are excluded, including junctions, and directories are checked again before
//! descent. This handles ordinary concurrent file changes; path-based enumeration is not a
//! security boundary against malicious concurrent replacement of directory ancestors.
use std::fs::{self, Metadata};
use std::io;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;

use crate::error::{AppError, AppResult};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum StorageCategory {
    Database,
    Originals,
    Thumbnails,
    Previews,
    Backups,
    Drafts,
    Logs,
    Other,
}

impl StorageCategory {
    const ALL: [Self; 8] = [Self::Database, Self::Originals, Self::Thumbnails, Self::Previews, Self::Backups, Self::Drafts, Self::Logs, Self::Other];

    fn index(self) -> usize { self as usize }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageUsagePart {
    pub category: StorageCategory,
    /// Decimal u64 string, preserving byte precision across JSON/JavaScript.
    pub bytes: String,
    pub files: u64,
    /// Failed entries may be directories containing an unknown number of files.
    pub failed: u64,
    /// Observed entries excluded as links, special files, or beyond a size/depth limit.
    pub skipped: u64,
    pub complete: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageUsage {
    pub root: String,
    pub measured_at_ms: i64,
    pub duration_ms: u64,
    pub total_bytes: String,
    pub file_count: u64,
    pub categories: Vec<StorageUsagePart>,
    pub complete: bool,
    pub failed: u64,
    pub skipped: u64,
    pub limit_reached: bool,
    pub excluded_web_view_data: bool,
}

#[derive(Clone, Copy)]
struct Limits { entries: u64, depth: usize, duration: Duration }

const LIMITS: Limits = Limits { entries: 1_000_000, depth: 64, duration: Duration::from_secs(30) };

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind { File, Directory, Other }

#[derive(Clone, Copy, Debug)]
struct Info { kind: Kind, bytes: u64, reparse: bool }

fn reparse_attribute(is_symlink: bool, attributes: u32) -> bool {
    // is_symlink alone misses Windows junctions and other reparse tags.
    is_symlink || attributes & 0x400 != 0 // FILE_ATTRIBUTE_REPARSE_POINT
}

fn info(metadata: Metadata) -> Info {
    #[cfg(windows)]
    let attributes = {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes()
    };
    #[cfg(not(windows))]
    let attributes = 0;
    let file_type = metadata.file_type();
    Info {
        kind: if file_type.is_file() { Kind::File } else if file_type.is_dir() { Kind::Directory } else { Kind::Other },
        bytes: metadata.len(),
        reparse: reparse_attribute(file_type.is_symlink(), attributes),
    }
}

struct Entry { path: PathBuf, info: io::Result<Info> }
type Entries = Box<dyn Iterator<Item = io::Result<Entry>>>;

/// Enumeration and metadata only. The adapter has no file-content read or mutation API.
trait FileSystem {
    fn metadata(&self, path: &Path) -> io::Result<Info>;
    fn entries(&self, path: &Path) -> io::Result<Entries>;
}

struct NativeFileSystem;

impl FileSystem for NativeFileSystem {
    fn metadata(&self, path: &Path) -> io::Result<Info> {
        fs::symlink_metadata(path).map(info)
    }

    fn entries(&self, path: &Path) -> io::Result<Entries> {
        Ok(Box::new(fs::read_dir(path)?.map(|entry| {
            let entry = entry?;
            // DirEntry metadata does not follow links and is already available from the
            // directory enumeration on Windows (including files currently open by the app).
            Ok(Entry { path: entry.path(), info: entry.metadata().map(info) })
        })))
    }
}

fn category(relative: &Path) -> StorageCategory {
    let mut components = relative.components();
    let Some(Component::Normal(first)) = components.next() else { return StorageCategory::Other };
    let first = first.to_string_lossy();
    #[cfg(windows)]
    let first = first.to_ascii_lowercase();
    match first.as_ref() {
        "blobs" => StorageCategory::Originals,
        "thumbs" => StorageCategory::Thumbnails,
        "previews" => StorageCategory::Previews,
        "backups" => StorageCategory::Backups,
        "drafts" | "draft-commits" | "draft-recovery" => StorageCategory::Drafts,
        "logs" => StorageCategory::Logs,
        "draft-local-invalidated" if components.next().is_none() => StorageCategory::Drafts,
        "pebblenote.db" | "pebblenote.db-wal" | "pebblenote.db-shm" | "pebblenote.db-journal" if components.next().is_none() => StorageCategory::Database,
        _ => StorageCategory::Other,
    }
}

#[derive(Default)]
struct Count { bytes: u64, files: u64, failed: u64, skipped: u64 }

#[derive(Default)]
struct Totals { counts: [Count; 8], bytes: u64, files: u64, failed: u64, skipped: u64, limit_reached: bool }

impl Totals {
    fn fail(&mut self, category: StorageCategory) {
        self.failed += 1;
        self.counts[category.index()].failed += 1;
    }

    fn skip(&mut self, category: StorageCategory) {
        self.skipped += 1;
        self.counts[category.index()].skipped += 1;
    }

    fn file(&mut self, category: StorageCategory, bytes: u64) {
        // Check both sums before updating either: total always equals the category sum.
        let part = &mut self.counts[category.index()];
        if let (Some(total), Some(subtotal)) = (self.bytes.checked_add(bytes), part.bytes.checked_add(bytes)) {
            self.bytes = total;
            part.bytes = subtotal;
            self.files += 1;
            part.files += 1;
        } else {
            self.skip(category);
        }
    }

    fn finish(self, root: &Path, elapsed: Duration) -> StorageUsage {
        let complete = self.failed == 0 && self.skipped == 0 && !self.limit_reached;
        StorageUsage {
            root: root.to_string_lossy().into_owned(),
            measured_at_ms: SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis().min(i64::MAX as u128) as i64,
            duration_ms: elapsed.as_millis().min(u64::MAX as u128) as u64,
            total_bytes: self.bytes.to_string(), file_count: self.files,
            categories: StorageCategory::ALL.into_iter().zip(self.counts).map(|(category, count)| StorageUsagePart {
                category, bytes: count.bytes.to_string(), files: count.files, failed: count.failed, skipped: count.skipped,
                // A global bound can leave unobserved entries in any category. Do not present
                // an unvisited category as a verified zero, even if its counters are zero.
                complete: count.failed == 0 && count.skipped == 0 && !self.limit_reached,
            }).collect(),
            complete, failed: self.failed, skipped: self.skipped, limit_reached: self.limit_reached,
            excluded_web_view_data: true,
        }
    }
}

struct Frame { entries: Entries, category: StorageCategory, depth: usize }

fn scan_with(root: &Path, fs: &impl FileSystem, limits: Limits, mut elapsed: impl FnMut() -> Duration) -> AppResult<StorageUsage> {
    let root_info = fs.metadata(root)?;
    if root_info.reparse { return Err(AppError::Other("Storage usage cannot scan a linked data folder.".into())); }
    if root_info.kind != Kind::Directory { return Err(AppError::Other("The application data folder is not a directory.".into())); }
    // An unreadable root is a failed query, not a successful 0-byte result.
    let mut stack = vec![Frame { entries: fs.entries(root)?, category: StorageCategory::Other, depth: 0 }];
    let mut totals = Totals::default();
    let mut visited = 0;
    while let Some(frame) = stack.last_mut() {
        // The deadline is checked between metadata operations; one OS call cannot be cancelled.
        if elapsed() >= limits.duration { totals.limit_reached = true; break; }
        let Some(entry) = frame.entries.next() else { stack.pop(); continue; };
        if visited >= limits.entries { totals.limit_reached = true; break; }
        visited += 1;
        let entry = match entry {
            Ok(entry) => entry,
            Err(_) => { totals.fail(frame.category); continue; }
        };
        let relative = match entry.path.strip_prefix(root) {
            Ok(relative) if relative.components().all(|c| matches!(c, Component::Normal(_))) && relative.components().next().is_some() => relative,
            _ => { totals.skip(frame.category); continue; }
        };
        let category = category(relative);
        let metadata = match entry.info {
            Ok(metadata) => metadata,
            Err(_) => { totals.fail(category); continue; }
        };
        if metadata.reparse { totals.skip(category); continue; }
        match metadata.kind {
            Kind::File => totals.file(category, metadata.bytes),
            Kind::Other => totals.skip(category),
            Kind::Directory => {
                if frame.depth >= limits.depth {
                    totals.limit_reached = true;
                    totals.skip(category);
                    continue;
                }
                // Do not descend using stale directory-entry attributes after ordinary changes.
                match fs.metadata(&entry.path) {
                    Ok(current) if current.reparse => { totals.skip(category); continue; }
                    Ok(current) if current.kind == Kind::Directory => {}
                    _ => { totals.fail(category); continue; }
                }
                match fs.entries(&entry.path) {
                    Ok(entries) => {
                        let depth = frame.depth + 1;
                        stack.push(Frame { entries, category, depth });
                    }
                    Err(_) => totals.fail(category),
                }
            }
        }
    }
    Ok(totals.finish(root, elapsed()))
}

/// Call on a blocking worker. The result is an observation during traversal, not an atomic
/// filesystem snapshot; file writes, WAL rotation, and retention may change it immediately.
pub fn scan(root: &Path) -> AppResult<StorageUsage> {
    let start = Instant::now();
    scan_with(root, &NativeFileSystem, LIMITS, || start.elapsed())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::BTreeMap;

    #[derive(Clone)]
    enum FixtureEntry { Item(&'static str, Result<Info, io::ErrorKind>), Error(io::ErrorKind) }

    #[derive(Default)]
    struct Fake {
        metadata: BTreeMap<PathBuf, Result<Info, io::ErrorKind>>,
        directories: BTreeMap<PathBuf, Result<Vec<FixtureEntry>, io::ErrorKind>>,
        opened: RefCell<Vec<PathBuf>>,
    }

    const DIR: Info = Info { kind: Kind::Directory, bytes: 0, reparse: false };
    fn file(bytes: u64) -> Info { Info { kind: Kind::File, bytes, reparse: false } }

    impl FileSystem for Fake {
        fn metadata(&self, path: &Path) -> io::Result<Info> {
            self.metadata.get(path).copied().unwrap_or(Err(io::ErrorKind::NotFound)).map_err(io::Error::from)
        }

        fn entries(&self, path: &Path) -> io::Result<Entries> {
            self.opened.borrow_mut().push(path.to_path_buf());
            let entries = self.directories.get(path).cloned().unwrap_or(Err(io::ErrorKind::NotFound)).map_err(io::Error::from)?;
            let path = path.to_path_buf();
            Ok(Box::new(entries.into_iter().map(move |entry| match entry {
                FixtureEntry::Item(name, metadata) => Ok(Entry { path: path.join(name), info: metadata.map_err(io::Error::from) }),
                FixtureEntry::Error(error) => Err(io::Error::from(error)),
            })))
        }
    }

    fn fake(entries: Vec<FixtureEntry>) -> Fake {
        let mut fs = Fake::default();
        fs.metadata.insert(PathBuf::from("root"), Ok(DIR));
        fs.directories.insert(PathBuf::from("root"), Ok(entries));
        fs
    }

    fn inspect(fs: &Fake) -> StorageUsage {
        scan_with(Path::new("root"), fs, LIMITS, || Duration::ZERO).unwrap()
    }

    #[test]
    fn physical_file_paths_are_counted_once_in_eight_categories_without_opening_contents() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("profile");
        fs::create_dir_all(&root).unwrap();
        let fixtures = [
            ("pebblenote.db", 10), ("pebblenote.db-wal", 11), ("pebblenote.db-shm", 12), ("pebblenote.db-journal", 13),
            ("blobs/aa/shared.png", 20), ("blobs/aa/shared.gif", 21), ("blobs/aa/separate-copy.png", 20),
            ("thumbs/aa/shared.webp", 30), ("previews/aa/shared.webp", 40),
            ("backups/snapshot.db", 50), ("backups/.backup.tmp", 51), ("backups/backup-status.json", 52),
            ("drafts/one.json", 60), ("draft-commits/one.json", 61), ("draft-recovery/archive/one.json", 62), ("draft-local-invalidated", 63),
            ("logs/app.log", 70), ("pending-uploads.json", 80), ("restore-pending.db", 81), ("migration-candidate.db", 82), ("unknown/extra.bin", 83), ("profile.lock", 0),
        ];
        for (name, length) in fixtures {
            let path = root.join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            // Deliberately invalid DB/JSON/images: the scanner must never parse their content.
            fs::write(path, vec![b'x'; length]).unwrap();
        }
        fs::write(dir.path().join("outside-webview-cache"), vec![0; 200]).unwrap();
        let report = scan(&root).unwrap();
        assert!(report.complete && report.excluded_web_view_data);
        assert_eq!(report.file_count, fixtures.len() as u64);
        assert_eq!(report.total_bytes, fixtures.iter().map(|(_, n)| n).sum::<usize>().to_string());
        assert_eq!(report.categories.iter().map(|p| p.bytes.as_str()).collect::<Vec<_>>(), ["46", "61", "30", "40", "153", "246", "70", "326"]);
        let serialized = serde_json::to_value(report).unwrap();
        assert!(serialized["totalBytes"].is_string());
        assert_eq!(serialized["categories"].as_array().unwrap().len(), 8);
    }

    #[test]
    fn root_failure_is_not_reported_as_empty_success() {
        let mut fs = fake(Vec::new());
        fs.directories.insert(PathBuf::from("root"), Err(io::ErrorKind::PermissionDenied));
        assert!(scan_with(Path::new("root"), &fs, LIMITS, || Duration::ZERO).is_err());
        fs.metadata.insert(PathBuf::from("root"), Ok(Info { reparse: true, ..DIR }));
        fs.opened.borrow_mut().clear();
        assert!(scan_with(Path::new("root"), &fs, LIMITS, || Duration::ZERO).is_err());
        assert!(fs.opened.borrow().is_empty());
        let missing = tempfile::tempdir().unwrap();
        assert!(scan(&missing.path().join("missing")).is_err());
    }

    #[test]
    fn partial_failures_preserve_other_files_and_do_not_expose_child_names() {
        let mut fs = fake(vec![
            FixtureEntry::Item("pebblenote.db", Ok(file(19))),
            FixtureEntry::Item("secret-filename", Err(io::ErrorKind::NotFound)),
            FixtureEntry::Item("blobs", Ok(DIR)),
            FixtureEntry::Error(io::ErrorKind::PermissionDenied),
        ]);
        fs.metadata.insert(PathBuf::from("root/blobs"), Ok(DIR));
        fs.directories.insert(PathBuf::from("root/blobs"), Err(io::ErrorKind::PermissionDenied));
        let report = inspect(&fs);
        assert!(!report.complete);
        assert_eq!((report.total_bytes.as_str(), report.file_count, report.failed, report.skipped), ("19", 1, 3, 0));
        assert!(!report.categories[StorageCategory::Originals.index()].complete);
        assert!(report.categories[StorageCategory::Database.index()].complete);
        assert!(!serde_json::to_string(&report).unwrap().contains("secret-filename"));
    }

    #[test]
    fn all_reparse_tags_and_directories_changed_to_links_are_skipped_without_descent() {
        assert!(reparse_attribute(false, 0x400)); // junction/unknown reparse tag, not is_symlink
        assert!(reparse_attribute(true, 0));
        assert!(!reparse_attribute(false, 0x10));
        let mut fs = fake(vec![
            FixtureEntry::Item("blobs", Ok(Info { reparse: true, ..DIR })),
            FixtureEntry::Item("thumbs", Ok(DIR)),
            FixtureEntry::Item("linked-file", Ok(Info { reparse: true, ..file(999) })),
            FixtureEntry::Item("ordinary", Ok(file(5))),
        ]);
        fs.metadata.insert(PathBuf::from("root/thumbs"), Ok(Info { reparse: true, ..DIR }));
        let report = inspect(&fs);
        assert_eq!(report.total_bytes, "5");
        assert_eq!(report.skipped, 3);
        assert!(!report.complete);
        assert_eq!(*fs.opened.borrow(), [PathBuf::from("root")]);
    }

    #[test]
    fn a_directory_disappearing_between_enumeration_and_descent_is_partial() {
        let fs = fake(vec![FixtureEntry::Item("drafts", Ok(DIR)), FixtureEntry::Item("healthy", Ok(file(7)))]);
        let report = inspect(&fs);
        assert_eq!((report.total_bytes.as_str(), report.failed), ("7", 1));
        assert!(!report.categories[StorageCategory::Drafts.index()].complete);
        assert_eq!(*fs.opened.borrow(), [PathBuf::from("root")]);
    }

    #[test]
    fn integer_precision_and_overflow_never_wrap_or_break_the_category_sum() {
        let fs = fake(vec![FixtureEntry::Item("pebblenote.db", Ok(file(u64::MAX))), FixtureEntry::Item("extra", Ok(file(1)))]);
        let report = inspect(&fs);
        assert_eq!(report.total_bytes, u64::MAX.to_string());
        assert_eq!(report.file_count, 1);
        assert_eq!(report.skipped, 1);
        assert!(!report.complete);
        assert_eq!(report.categories.iter().map(|p| p.bytes.parse::<u64>().unwrap()).sum::<u64>(), u64::MAX);
        assert_eq!(serde_json::to_value(report).unwrap()["totalBytes"], u64::MAX.to_string());
    }

    #[test]
    fn entry_depth_and_time_bounds_are_explicit_partial_results() {
        let fs = fake(vec![FixtureEntry::Item("one", Ok(file(3))), FixtureEntry::Item("two", Ok(file(4)))]);
        let report = scan_with(Path::new("root"), &fs, Limits { entries: 1, ..LIMITS }, || Duration::ZERO).unwrap();
        assert_eq!(report.total_bytes, "3");
        assert!(report.limit_reached && !report.complete);
        assert!(report.categories.iter().all(|p| !p.complete));
        let directory = fake(vec![FixtureEntry::Item("blobs", Ok(DIR))]);
        let report = scan_with(Path::new("root"), &directory, Limits { depth: 0, ..LIMITS }, || Duration::ZERO).unwrap();
        assert!(report.limit_reached && !report.complete);
        assert_eq!(report.skipped, 1);
        assert_eq!(*directory.opened.borrow(), [PathBuf::from("root")]);
        let report = scan_with(Path::new("root"), &fs, LIMITS, || LIMITS.duration).unwrap();
        assert!(report.limit_reached && !report.complete);
        assert_eq!(report.file_count, 0);
    }

    #[test]
    fn exact_entry_budget_and_empty_directories_can_still_be_complete() {
        let fs = fake(vec![FixtureEntry::Item("one", Ok(file(3)))]);
        let report = scan_with(Path::new("root"), &fs, Limits { entries: 1, ..LIMITS }, || Duration::ZERO).unwrap();
        assert!(report.complete && !report.limit_reached);
        let report = inspect(&fake(Vec::new()));
        assert!(report.complete);
        assert_eq!(report.total_bytes, "0");
    }

    #[cfg(windows)]
    #[test]
    fn an_exclusively_open_profile_lock_can_still_be_measured_from_directory_metadata() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("profile.lock");
        fs::write(&path, [0; 17]).unwrap();
        let _lock = fs::OpenOptions::new().read(true).write(true).share_mode(0).open(&path).unwrap();
        let report = scan(dir.path()).unwrap();
        assert!(report.complete);
        assert_eq!(report.total_bytes, "17");
        assert_eq!(report.categories[StorageCategory::Other.index()].files, 1);
    }
}
