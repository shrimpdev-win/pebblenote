use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use r2d2_sqlite::rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::paths::AppPaths;
use crate::recovery::{atomic_write, remove_if_exists, unique_path};

const KEEP: usize = 7;
/// Pre-restore safety copies are rotated separately so regular backups never push them out.
const KEEP_BEFORE_RESTORE: usize = 3;
const PREFIX: &str = "pebblenote-";
const LEGACY_PREFIXES: &[&str] = &["memomaster-", "memomanager-"];
const BEFORE_RESTORE_SUFFIX: &str = "-before-restore.db";
static BACKUP_WRITER: Mutex<()> = Mutex::new(());
static STATUS_CACHE: LazyLock<Mutex<HashMap<PathBuf, BackupStatus>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupStatus {
    pub last_success_ms: Option<i64>,
    pub last_success_name: Option<String>,
    pub last_failure_ms: Option<i64>,
    pub last_error: Option<String>,
}

pub fn status(dir: &Path) -> BackupStatus {
    if let Some(status) = STATUS_CACHE.lock().unwrap_or_else(|e| e.into_inner()).get(dir) {
        return status.clone();
    }
    std::fs::read(dir.join("backup-status.json")).ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
}

fn record_result(dir: &Path, result: &AppResult<PathBuf>) {
    let mut current = status(dir);
    match result {
        Ok(path) => {
            current.last_success_ms = Some(crate::db::now_ms());
            current.last_success_name = path.file_name().map(|name| name.to_string_lossy().into_owned());
            current.last_error = None;
        }
        Err(error) => {
            current.last_failure_ms = Some(crate::db::now_ms());
            current.last_error = Some(error.to_string());
        }
    }
    STATUS_CACHE.lock().unwrap_or_else(|e| e.into_inner()).insert(dir.to_path_buf(), current.clone());
    if let Ok(bytes) = serde_json::to_vec(&current)
        && let Err(error) = atomic_write(&dir.join("backup-status.json"), &bytes) {
            log::warn!("could not persist backup status: {error}");
        }
}

/// Local date/time stamp: `YYYYMMDD` or, with `with_time`, `YYYYMMDD-HHMMSS`.
pub fn local_stamp(with_time: bool) -> String {
    // GetLocalTime lives in Win32_System_SystemInformation.
    let t = unsafe { windows::Win32::System::SystemInformation::GetLocalTime() };
    let date = format!("{:04}{:02}{:02}", t.wYear, t.wMonth, t.wDay);
    if with_time { format!("{date}-{:02}{:02}{:02}", t.wHour, t.wMinute, t.wSecond) } else { date }
}

fn strip_prefix(name: &str) -> Option<&str> {
    name.strip_prefix(PREFIX)
        .or_else(|| LEGACY_PREFIXES.iter().find_map(|p| name.strip_prefix(p)))
}

fn is_before_restore(p: &Path) -> bool {
    p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.ends_with(BEFORE_RESTORE_SUFFIX))
}

/// All backup files (regular and pre-restore, including legacy `memomaster-` files), oldest first.
fn backups(dir: &Path) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = std::fs::read_dir(dir)
        .map(|rd| rd.flatten().map(|e| e.path()).collect())
        .unwrap_or_default();
    files.retain(|p| {
        p.file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| strip_prefix(n).is_some() && n.ends_with(".db"))
    });
    files.sort_by(|a, b| {
        let key = |p: &Path| {
            let name = p.file_name()
                .and_then(|n| n.to_str())
                .and_then(strip_prefix)
                .unwrap_or_default()
                .to_owned()
                .trim_end_matches(".db").trim_end_matches("-before-restore").to_string();
            // Lexical sorting puts '-0001' before '.db'. Parse the sequence so a
            // second snapshot in the same second really is newer than the first.
            let stamp = name.get(..15).unwrap_or(&name).to_string();
            let sequence = name.get(16..).and_then(|value| value.parse::<u64>().ok()).unwrap_or(0);
            (stamp, sequence)
        };
        key(a).cmp(&key(b)).then_with(|| a.cmp(b))
    });
    files
}

/// Deletes all but the newest `keep` files of one kind (regular or pre-restore).
fn rotate(dir: &Path, before_restore: bool, keep: usize) {
    let group: Vec<PathBuf> = backups(dir).into_iter().filter(|p| is_before_restore(p) == before_restore).collect();
    for old in group.iter().take(group.len().saturating_sub(keep)) {
        let _ = std::fs::remove_file(old);
    }
}

/// Writes a consistent snapshot with `VACUUM INTO` and keeps the newest 7 (PRD F7-3).
/// Images remain separate; `referenced_blobs` allows GC to retain images needed by snapshots.
pub fn create(conn: &Connection, dir: &Path) -> AppResult<PathBuf> {
    let _writer = BACKUP_WRITER.lock().unwrap_or_else(|e| e.into_inner());
    let result = (|| {
        std::fs::create_dir_all(dir)?;
        let path = next_backup_path(dir, false);
        let temporary = unique_path(dir, "backup", "tmp");
        let snapshot: AppResult<()> = (|| {
            conn.execute("VACUUM INTO ?1", [temporary.to_string_lossy()])?;
            validate_candidate(&temporary, crate::db::migrations::latest_version())?;
            std::fs::OpenOptions::new().write(true).open(&temporary)?.sync_all()?;
            std::fs::rename(&temporary, &path)?;
            Ok(())
        })();
        if snapshot.is_err() { let _ = remove_if_exists(&temporary); }
        snapshot?;
        rotate(dir, false, KEEP);
        Ok(path)
    })();
    record_result(dir, &result);
    result
}

fn next_backup_path(dir: &Path, before_restore: bool) -> PathBuf {
    let stamp = local_stamp(true);
    let ending = if before_restore { BEFORE_RESTORE_SUFFIX } else { ".db" };
    (0..).map(|i| dir.join(if i == 0 {
        format!("{PREFIX}{stamp}{ending}")
    } else {
        format!("{PREFIX}{stamp}-{i:04}{ending}")
    })).find(|path| !path.exists()).expect("unbounded range")
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupInfo {
    pub name: String,
    pub size: u64,
    pub modified_ms: i64,
}

/// Backups in the folder, newest first.
pub fn list(dir: &Path) -> Vec<BackupInfo> {
    let mut out: Vec<BackupInfo> = backups(dir)
        .into_iter()
        .filter_map(|p| {
            let meta = std::fs::metadata(&p).ok()?;
            let modified_ms = meta
                .modified()
                .ok()?
                .duration_since(std::time::UNIX_EPOCH)
                .ok()?
                .as_millis() as i64;
            Some(BackupInfo { name: p.file_name()?.to_string_lossy().into_owned(), size: meta.len(), modified_ms })
        })
        .collect();
    out.reverse();
    out
}

/// File waiting to replace the live database on the next start.
fn pending_path(paths: &AppPaths) -> std::path::PathBuf {
    paths.root.join("restore-pending.db")
}

fn check_version(conn: &Connection, max_version: i64) -> AppResult<()> {
    let version: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if version < 1 { return Err(AppError::Other(crate::i18n::t("err.notBackup"))); }
    if version > max_version { return Err(AppError::Other(crate::i18n::t("err.newerBackup"))); }
    Ok(())
}

type Schema = BTreeMap<(String, String), (String, String)>;

fn schema(conn: &Connection) -> AppResult<Schema> {
    let mut stmt = conn.prepare("SELECT type, name, tbl_name, coalesce(sql, '') FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'")?;
    Ok(stmt.query_map([], |r| {
        let sql: String = r.get(3)?;
        Ok(((r.get(0)?, r.get(1)?), (r.get(2)?, sql.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase())))
    })?.collect::<Result<_, _>>()?)
}

/// Candidate only: migrations and FTS checks must never modify the selected source or live DB.
pub(crate) fn validate_candidate(path: &Path, max_version: i64) -> AppResult<()> {
    let mut conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    check_version(&conn, max_version)?;
    let integrity: String = conn.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
    if integrity != "ok" { return Err(AppError::Other(format!("Database integrity check failed: {integrity}"))); }
    conn.pragma_update(None, "foreign_keys", "ON")?;
    crate::db::migrations::run(&mut conn)?;
    let mut expected = Connection::open_in_memory()?;
    crate::db::migrations::run(&mut expected)?;
    if schema(&conn)? != schema(&expected)? {
        return Err(AppError::Other("Database schema differs from this application's schema".into()));
    }
    if conn.prepare("PRAGMA foreign_key_check")?.exists([])? {
        return Err(AppError::Other("Database contains invalid foreign-key references".into()));
    }
    // PRAGMA integrity_check alone does not check external-content FTS indexes.
    conn.execute("INSERT INTO clips_fts(clips_fts, rank) VALUES ('integrity-check', 1)", [])?;
    conn.execute("INSERT INTO notes_fts(notes_fts, rank) VALUES ('integrity-check', 1)", [])?;
    // Candidate must be a self-contained file, without an uncheckpointed sidecar.
    conn.pragma_update(None, "journal_mode", "DELETE")?;
    drop(conn);
    Ok(())
}

/// SQLite creates a consistent snapshot, including committed WAL pages from the source.
/// A raw filesystem copy of a live SQLite main file is never used for preparation.
pub(crate) fn snapshot_validated(source: &Path, target: &Path, max_version: i64) -> AppResult<()> {
    if target.exists() { return Err(AppError::Other(format!("Snapshot destination already exists: {}", target.display()))); }
    let result: AppResult<()> = (|| {
        let conn = Connection::open_with_flags(source, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        check_version(&conn, max_version)?;
        conn.execute("VACUUM INTO ?1", [target.to_string_lossy()])?;
        drop(conn);
        validate_candidate(target, max_version)?;
        std::fs::OpenOptions::new().write(true).open(target)?.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = remove_if_exists(target);
        for suffix in ["-wal", "-shm", "-journal"] {
            let _ = remove_if_exists(&PathBuf::from(format!("{}{suffix}", target.display())));
        }
    }
    result
}

pub fn stage_restore(live: &Connection, paths: &AppPaths, source: &Path, max_version: i64) -> AppResult<()> {
    let temporary = unique_path(&paths.root, "restore", "tmp");
    let result: AppResult<()> = (|| {
        snapshot_validated(source, &temporary, max_version)?;
        let busy: i64 = live.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r.get(0))?;
        if busy != 0 { return Err(AppError::Other("Database is busy; restore was not staged".into())); }
        std::fs::rename(&temporary, pending_path(paths))?;
        Ok(())
    })();
    if result.is_err() { let _ = remove_if_exists(&temporary); }
    result
}

#[derive(Serialize, Deserialize)]
struct RestoreJournal {
    /// A fully validated, standalone snapshot of the last working database.
    previous_backup: Option<String>,
}

fn journal_path(paths: &AppPaths) -> PathBuf { paths.root.join("restore-journal.json") }

/// A user-visible, unique `{stem}-{ms}.{ext}` path.
fn visible_unique(parent: &Path, stem: &str, extension: &str) -> PathBuf {
    let at = crate::db::now_ms();
    (0..).map(|i| parent.join(if i == 0 { format!("{stem}-{at}.{extension}") } else { format!("{stem}-{at}-{i}.{extension}") }))
        .find(|path| !path.exists()).expect("unbounded range")
}

/// Moves the live database and its WAL/SHM together, so committed WAL content stays with it.
fn set_aside_live_database(paths: &AppPaths, target: &Path) -> AppResult<()> {
    for suffix in ["-wal", "-shm"] {
        let side = PathBuf::from(format!("{}{suffix}", paths.db.display()));
        if side.exists() {
            std::fs::rename(&side, PathBuf::from(format!("{}{suffix}", target.display())))?;
        }
    }
    std::fs::rename(&paths.db, target)?;
    Ok(())
}

fn clear_live_sidecars(paths: &AppPaths) -> AppResult<()> {
    for suffix in ["-wal", "-shm", "-journal"] {
        remove_if_exists(&PathBuf::from(format!("{}{suffix}", paths.db.display())))?;
    }
    Ok(())
}

fn rollback(paths: &AppPaths, journal: &RestoreJournal) -> AppResult<()> {
    if let Some(name) = &journal.previous_backup {
        if name.contains(['/', '\\', ':']) || !name.starts_with(PREFIX) || !name.ends_with(BEFORE_RESTORE_SUFFIX) {
            return Err(AppError::Other("Invalid restore recovery record; original files were preserved".into()));
        }
        let temporary = unique_path(&paths.root, "rollback", "tmp");
        snapshot_validated(&paths.backups.join(name), &temporary, crate::db::migrations::latest_version())?;
        let result: AppResult<()> = (|| {
            clear_live_sidecars(paths)?;
            std::fs::rename(&temporary, &paths.db)?;
            Ok(())
        })();
        if result.is_err() { let _ = remove_if_exists(&temporary); }
        result?;
    } else {
        // A first-profile restore has no previous database to roll back to. If the
        // atomic rename completed before interruption, retain the validated restored
        // DB. If it has not run yet, retry the pending candidate. With neither file,
        // keep the recovery record and stop startup instead of creating a blank DB.
        if paths.db.exists() {
            validate_candidate(&paths.db, crate::db::migrations::latest_version())?;
        } else if !pending_path(paths).exists() {
            return Err(AppError::Other(format!("Restore recovery needs its candidate file in {}; an empty database was not created", paths.root.display())));
        }
    }
    remove_if_exists(&journal_path(paths))?;
    Ok(())
}

/// Must run with exclusive profile ownership, before a pool or any worker is started.
/// A durable journal first recovers the preceding valid snapshot. If replacement
/// had not consumed the pending candidate, startup then retries that candidate;
/// after replacement, the consumed candidate leaves the preceding snapshot active.
pub fn apply_pending_restore(paths: &AppPaths) -> AppResult<bool> {
    let record = journal_path(paths);
    if record.exists() {
        let journal: RestoreJournal = serde_json::from_slice(&std::fs::read(&record)?)?;
        rollback(paths, &journal)?;
        log::warn!("interrupted restore rolled back; original database recovered");
    }
    let pending = pending_path(paths);
    if !pending.exists() { return Ok(false); }
    // Includes old-version pending files left by a previous application version. A candidate
    // that cannot be applied must not stop every later startup: it is kept beside the profile
    // and the current database stays in use (PRD-0.2 A-04).
    if let Err(error) = validate_candidate(&pending, crate::db::migrations::latest_version()) {
        let kept = visible_unique(&paths.root, "restore-failed", "db");
        std::fs::rename(&pending, &kept)?;
        log::warn!("restore candidate set aside as {}: {error}", kept.display());
        crate::startup::show_warning(&crate::i18n::tf("startup.restoreSkipped", &[("e", &error), ("path", &kept.display())]));
        return Ok(false);
    }
    let previous_backup = if paths.db.exists() {
        std::fs::create_dir_all(&paths.backups)?;
        let keep = next_backup_path(&paths.backups, true);
        match snapshot_validated(&paths.db, &keep, crate::db::migrations::latest_version()) {
            Ok(()) => Some(keep.file_name().expect("backup filename").to_string_lossy().into_owned()),
            Err(error) => {
                // The live database could not be copied and verified: often the very damage the
                // restore is meant to repair, or no space for a copy. Rename it with its WAL
                // instead (no extra space, bytes untouched) and apply the chosen backup.
                let _ = remove_if_exists(&keep);
                let kept = visible_unique(&paths.root, "before-restore-unverified", "db");
                set_aside_live_database(paths, &kept)?;
                log::warn!("live database could not be verified before restore ({error}); kept as {}", kept.display());
                None
            }
        }
    } else { None };
    let journal = RestoreJournal { previous_backup };
    atomic_write(&record, &serde_json::to_vec(&journal)?)?;
    #[cfg(feature = "native-validation")]
    crate::validation::restore_fault::at_stage(paths, crate::validation::restore_fault::Stage::JournalWritten)?;
    let replace: AppResult<()> = (|| {
        clear_live_sidecars(paths)?;
        // Windows MoveFileExW replacement is atomic; the old file is never removed first.
        std::fs::rename(&pending, &paths.db)?;
        #[cfg(feature = "native-validation")]
        crate::validation::restore_fault::at_stage(paths, crate::validation::restore_fault::Stage::DatabaseReplaced)?;
        remove_if_exists(&record)?;
        Ok(())
    })();
    if let Err(error) = replace {
        if let Err(recovery) = rollback(paths, &journal) {
            return Err(AppError::Other(format!("Restore failed: {error}. Recovery pending in {}: {recovery}", paths.root.display())));
        }
        return Err(AppError::Other(format!("Restore failed; previous database recovered in {}: {error}", paths.root.display())));
    }
    rotate(&paths.backups, true, KEEP_BEFORE_RESTORE);
    Ok(true)
}

fn database_references(conn: &Connection) -> AppResult<HashSet<String>> {
    let mut refs = crate::db::clips::referenced_blobs(conn)?;
    let has_background: bool = conn.prepare("SELECT 1 FROM pragma_table_info('notes') WHERE name = 'bg_hash'")?.exists([])?;
    if has_background { refs.extend(crate::db::notes::background_blobs(conn)?); }
    refs.extend(crate::db::settings::referenced_blobs(conn)?);
    if refs.iter().any(|hash| !crate::blob::is_valid_hash(hash)) {
        return Err(AppError::Other("Backup has invalid image references; image cleanup was skipped".into()));
    }
    Ok(refs)
}

/// Fail closed: callers must skip image GC if any retained backup cannot be read.
pub fn referenced_blobs(dir: &Path) -> AppResult<HashSet<String>> {
    let mut refs = HashSet::new();
    // Do not use the forgiving UI list helper here: unreadable directory entries must
    // prevent collection instead of looking like an empty backup set.
    for entry in std::fs::read_dir(dir)? {
        let path = entry?.path();
        let included = path.file_name().and_then(|name| name.to_str())
            .is_some_and(|name| strip_prefix(name).is_some() && name.ends_with(".db"));
        if !included { continue; }
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        refs.extend(database_references(&conn)?);
    }
    Ok(refs)
}

pub fn missing_images(source: &Path, paths: &AppPaths) -> AppResult<usize> {
    let temporary = unique_path(&paths.root, "inspect-restore", "tmp");
    snapshot_validated(source, &temporary, crate::db::migrations::latest_version())?;
    let result = (|| {
        let conn = Connection::open_with_flags(&temporary, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let store = crate::blob::BlobStore::new(paths);
        let mut stmt = conn.prepare("SELECT blob_hash FROM clips WHERE kind = 'image' AND blob_hash IS NOT NULL UNION SELECT blob_hash FROM note_blobs")?;
        let mut refs: HashSet<String> = stmt.query_map([], |r| r.get(0))?.collect::<Result<_, _>>()?;
        refs.extend(crate::db::notes::background_blobs(&conn)?);
        refs.extend(crate::db::settings::referenced_blobs(&conn)?);
        if refs.iter().any(|hash| !crate::blob::is_valid_hash(hash)) {
            return Err(AppError::Other("Invalid image reference in restore candidate".into()));
        }
        let mut missing = 0;
        for hash in refs {
            if !stored_image_available(&store, &hash)? { missing += 1; }
        }
        Ok(missing)
    })();
    remove_if_exists(&temporary)?;
    result
}

fn stored_image_available(store: &crate::blob::BlobStore, hash: &str) -> AppResult<bool> {
    // A GIF's PNG fallback has a different pixel hash from its animation identity. Do
    // not call that image complete when the animation sidecar has been lost.
    for (path, gif) in [(store.gif(hash), true), (store.original(hash), false)] {
        let file = match std::fs::File::open(path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        if file.metadata()?.len() > crate::imaging::MAX_IMAGE_BYTES as u64 { continue; }
        let mut bytes = Vec::new();
        file.take(crate::imaging::MAX_IMAGE_BYTES as u64 + 1).read_to_end(&mut bytes)?;
        let Ok(image) = crate::imaging::decode(&bytes) else { continue };
        if gif && !crate::imaging::is_gif(&bytes) { continue; }
        if crate::imaging::content_hash(&bytes, &image) == hash { return Ok(true); }
        // Compatibility with the early GIF sidecar implementation's pixel addresses.
        if gif && crate::imaging::pixel_hash(&image) == hash { return Ok(true); }
    }
    Ok(false)
}

/// Creates today's automatic backup if none exists yet.
pub fn daily(conn: &Connection, dir: &Path) -> AppResult<Option<PathBuf>> {
    let today = local_stamp(false);
    let exists = backups(dir)
        .iter()
        .filter(|p| !is_before_restore(p))
        .any(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .and_then(strip_prefix)
                .is_some_and(|s| s.starts_with(&today))
        });
    if exists { Ok(None) } else { create(conn, dir).map(Some) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::migrations;

    #[test]
    fn staged_restore_replaces_db_and_keeps_previous() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().to_path_buf());
        paths.ensure().unwrap();
        let mut live = Connection::open(&paths.db).unwrap();
        migrations::run(&mut live).unwrap();
        live.execute("INSERT INTO settings VALUES ('marker', '\"live\"')", []).unwrap();
        let snap = create(&live, &paths.backups).unwrap();
        live.execute("UPDATE settings SET value = '\"changed\"' WHERE key = 'marker'", []).unwrap();

        let junk = dir.path().join("junk.db");
        std::fs::write(&junk, b"not sqlite").unwrap();
        let schema = migrations::latest_version();
        assert!(stage_restore(&live, &paths, &junk, schema).is_err());
        assert!(stage_restore(&live, &paths, &snap, schema - 1).is_err(), "newer schema must be rejected");

        stage_restore(&live, &paths, &snap, schema).unwrap();
        drop(live);
        assert!(apply_pending_restore(&paths).unwrap());
        assert!(!apply_pending_restore(&paths).unwrap());

        let restored = Connection::open(&paths.db).unwrap();
        let v: String = restored.query_row("SELECT value FROM settings WHERE key = 'marker'", [], |r| r.get(0)).unwrap();
        assert_eq!(v, "\"live\"");
        assert!(list(&paths.backups).iter().any(|b| b.name.ends_with("-before-restore.db")));
    }

    #[test]
    fn creates_snapshot_once_per_day_and_rotates() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = Connection::open_in_memory().unwrap();
        migrations::run(&mut conn).unwrap();

        assert!(daily(&conn, dir.path()).unwrap().is_some());
        assert!(daily(&conn, dir.path()).unwrap().is_none());

        for i in 0..5 {
            std::fs::write(dir.path().join(format!("{}2000010{i}-000000.db", LEGACY_PREFIXES[0])), b"old").unwrap();
        }
        for i in 5..10 {
            std::fs::write(dir.path().join(format!("{PREFIX}2000010{i}-000000.db")), b"old").unwrap();
        }
        // Sorts before every regular backup, so a shared rotation would delete it first.
        let restore_copy = dir.path().join(format!("{}19990101-000000{BEFORE_RESTORE_SUFFIX}", LEGACY_PREFIXES[0]));
        std::fs::write(&restore_copy, b"pre").unwrap();
        let path = create(&conn, dir.path()).unwrap();
        let left = backups(dir.path());
        assert_eq!(left.len(), KEEP + 1, "pre-restore copy is not part of regular rotation");
        assert!(left.contains(&path) && left.contains(&restore_copy));

        for i in 0..5 {
            std::fs::write(dir.path().join(format!("{PREFIX}1998010{i}-000000{BEFORE_RESTORE_SUFFIX}")), b"pre").unwrap();
        }
        rotate(dir.path(), true, KEEP_BEFORE_RESTORE);
        let pre: Vec<_> = backups(dir.path()).into_iter().filter(|p| is_before_restore(p)).collect();
        assert_eq!(pre.len(), KEEP_BEFORE_RESTORE);
        assert!(pre.contains(&restore_copy), "newest pre-restore copies are kept");
        assert_eq!(backups(dir.path()).len(), KEEP + KEEP_BEFORE_RESTORE);
        let snap = Connection::open(&path).unwrap();
        let v: i64 = snap.pragma_query_value(None, "user_version", |r| r.get(0)).unwrap();
        let src: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0)).unwrap();
        assert_eq!(v, src);
    }

    fn database(path: &Path, marker: &str) -> Connection {
        let mut conn = Connection::open(path).unwrap();
        migrations::run(&mut conn).unwrap();
        conn.execute("INSERT INTO settings VALUES ('marker', ?1)", [format!("\"{marker}\"")]).unwrap();
        conn
    }

    fn marker(path: &Path) -> String {
        Connection::open(path).unwrap().query_row("SELECT value FROM settings WHERE key='marker'", [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn invalid_schema_and_foreign_keys_do_not_replace_staged_restore() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().join("profile"));
        paths.ensure().unwrap();
        let live = database(&paths.db, "live");
        let good = create(&live, &paths.backups).unwrap();
        stage_restore(&live, &paths, &good, migrations::latest_version()).unwrap();
        let previous = std::fs::read(pending_path(&paths)).unwrap();
        let wrong = dir.path().join("wrong.db");
        let conn = Connection::open(&wrong).unwrap();
        conn.execute_batch("CREATE TABLE clips(x); CREATE TABLE notes(x); CREATE TABLE settings(x); PRAGMA user_version=3;").unwrap();
        drop(conn);
        assert!(stage_restore(&live, &paths, &wrong, migrations::latest_version()).is_err());
        assert_eq!(std::fs::read(pending_path(&paths)).unwrap(), previous);
        let invalid = dir.path().join("foreign-key.db");
        let conn = database(&invalid, "invalid");
        conn.pragma_update(None, "foreign_keys", "OFF").unwrap();
        conn.execute("INSERT INTO note_blobs VALUES (99, ?1)", ["a".repeat(64)]).unwrap();
        drop(conn);
        assert!(stage_restore(&live, &paths, &invalid, migrations::latest_version()).is_err());
        assert_eq!(std::fs::read(pending_path(&paths)).unwrap(), previous);
        assert_eq!(marker(&paths.db), "\"live\"");
    }

    #[test]
    fn snapshots_include_uncheckpointed_source_wal() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source.db");
        let conn = database(&source, "before");
        conn.pragma_update(None, "journal_mode", "WAL").unwrap();
        conn.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
        conn.execute("UPDATE settings SET value='\"in-wal\"' WHERE key='marker'", []).unwrap();
        assert!(source.with_extension("db-wal").exists());
        let target = dir.path().join("snapshot.db");
        snapshot_validated(&source, &target, migrations::latest_version()).unwrap();
        assert_eq!(marker(&target), "\"in-wal\"");
        assert!(!target.with_extension("db-wal").exists());
    }

    #[test]
    fn v9_backup_is_upgraded_in_the_candidate_without_changing_its_source() {
        assert_historical_backup_upgrade(9);
    }

    #[test]
    fn v10_backup_is_upgraded_in_the_candidate_without_changing_its_source() {
        assert_historical_backup_upgrade(10);
    }

    #[test]
    fn v11_backup_is_upgraded_in_the_candidate_without_changing_its_source() {
        assert_historical_backup_upgrade(11);
    }

    fn assert_historical_backup_upgrade(version: usize) {
        use r2d2_sqlite::rusqlite::types::Value;
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join(format!("v{version}-backup.db"));
        let conn = Connection::open(&source).unwrap();
        migrations::test_schema_at(&conn, version);
        conn.execute_batch(
            "INSERT INTO settings VALUES ('marker','\"historical backup\"');
             INSERT INTO clips(id,kind,text,hash,byte_size,pinned,created_at,last_used_at,source_title)
             VALUES (23,'text','preserved searchable text','historical-clip',25,1,10,20,'metadata-only needle'),
                    (24,'image',NULL,'historical-image',40,0,30,30,NULL);
             UPDATE clips SET ocr_text='preserved searchable image' WHERE id=24;
             INSERT INTO notes(id,doc,content_text,created_at,updated_at)
             VALUES (42,'{}','preserved note',10,20);
             INSERT INTO note_blobs VALUES (42,'preserved-blob');",
        ).unwrap();
        let data = |db: &Connection| -> Vec<Vec<Vec<Value>>> {
            ["clips", "notes", "note_blobs", "settings"].iter().map(|table| {
                // v14 adds notes.bg_locked and v16 notes.edit_locked; every column the backup already had must be unchanged.
                let names: Vec<String> = db.prepare(&format!("SELECT name FROM pragma_table_info('{table}')")).unwrap()
                    .query_map([], |row| row.get::<_, String>(0)).unwrap()
                    .collect::<Result<Vec<_>, _>>().unwrap()
                    .into_iter().filter(|name| name != "bg_locked" && name != "edit_locked").collect();
                let mut stmt = db.prepare(&format!("SELECT {} FROM {table} ORDER BY 1, 2", names.join(","))).unwrap();
                let columns = stmt.column_count();
                stmt.query_map([], |row| (0..columns).map(|i| row.get(i)).collect::<Result<Vec<Value>, _>>())
                    .unwrap().collect::<Result<Vec<_>, _>>().unwrap()
            }).collect()
        };
        let before = data(&conn);
        drop(conn);
        let original = std::fs::read(&source).unwrap();
        let target = dir.path().join("candidate.db");
        snapshot_validated(&source, &target, migrations::latest_version()).unwrap();
        assert_eq!(std::fs::read(&source).unwrap(), original, "selected backup must remain byte-identical");
        let candidate = Connection::open(&target).unwrap();
        assert_eq!(candidate.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0)).unwrap(), migrations::latest_version());
        let mut fresh = Connection::open_in_memory().unwrap();
        migrations::run(&mut fresh).unwrap();
        assert_eq!(schema(&candidate).unwrap(), schema(&fresh).unwrap());
        assert_eq!(data(&candidate), before, "backup migration must preserve every stored user column");
        assert_eq!(candidate.query_row("SELECT count(*) FROM notes WHERE bg_locked <> 0 OR edit_locked <> 0", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        assert_eq!(marker(&target), "\"historical backup\"");
        let ids: Vec<i64> = crate::db::clips::list(&candidate, &crate::db::clips::ListQuery {
            query: Some("searchable".into()), limit: 51, ..Default::default()
        }).unwrap().into_iter().map(|clip| clip.id).collect();
        assert_eq!(ids, [24, 23], "restored recent image precedes the older pinned text");
        let pinned_ids: Vec<i64> = crate::db::clips::list(&candidate, &crate::db::clips::ListQuery {
            pinned_only: true, limit: 51, ..Default::default()
        }).unwrap().into_iter().map(|clip| clip.id).collect();
        assert_eq!(pinned_ids, [23]);
        let metadata_ids: Vec<i64> = crate::db::clips::list(&candidate, &crate::db::clips::ListQuery {
            query: Some("metadata-only".into()), limit: 51, ..Default::default()
        }).unwrap().into_iter().map(|clip| clip.id).collect();
        assert_eq!(metadata_ids, [23]);
        assert_eq!(candidate.query_row("SELECT content_text FROM notes WHERE id=42", [], |r| r.get::<_, String>(0)).unwrap(), "preserved note");
        assert_eq!(candidate.query_row("SELECT blob_hash FROM note_blobs WHERE note_id=42", [], |r| r.get::<_, String>(0)).unwrap(), "preserved-blob");
        assert!(!target.with_extension("db-wal").exists());
    }

    #[test]
    fn validation_rejects_damaged_fts_and_unexpected_triggers() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source.db");
        let conn = database(&source, "source");
        conn.execute("INSERT INTO notes(doc, content_text, created_at, updated_at) VALUES ('{}', 'searchable content', 0, 0)", []).unwrap();
        conn.execute("INSERT INTO notes_fts(notes_fts) VALUES ('delete-all')", []).unwrap();
        assert!(snapshot_validated(&source, &dir.path().join("fts.db"), migrations::latest_version()).is_err());
        conn.execute("INSERT INTO notes_fts(notes_fts) VALUES ('rebuild')", []).unwrap();
        conn.execute_batch("CREATE TRIGGER unexpected AFTER INSERT ON settings BEGIN DELETE FROM notes; END;").unwrap();
        assert!(snapshot_validated(&source, &dir.path().join("trigger.db"), migrations::latest_version()).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn locked_pending_never_removes_the_live_database() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().join("profile"));
        paths.ensure().unwrap();
        let live = database(&paths.db, "live");
        let backup = create(&live, &paths.backups).unwrap();
        stage_restore(&live, &paths, &backup, migrations::latest_version()).unwrap();
        drop(live);
        let lock = std::fs::OpenOptions::new().read(true).share_mode(0).open(pending_path(&paths)).unwrap();
        assert!(apply_pending_restore(&paths).is_err());
        assert!(paths.db.exists());
        assert_eq!(marker(&paths.db), "\"live\"");
        drop(lock);
        assert!(apply_pending_restore(&paths).unwrap());
    }

    #[test]
    fn an_invalid_pending_restore_is_set_aside_instead_of_blocking_every_start() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().join("profile"));
        paths.ensure().unwrap();
        drop(database(&paths.db, "live"));
        std::fs::write(pending_path(&paths), b"damaged candidate").unwrap();
        assert!(!apply_pending_restore(&paths).unwrap(), "startup continues with the current database");
        assert!(!pending_path(&paths).exists());
        assert_eq!(marker(&paths.db), "\"live\"");
        let kept: Vec<_> = std::fs::read_dir(&paths.root).unwrap().flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with("restore-failed-")).collect();
        assert_eq!(kept.len(), 1);
        assert_eq!(std::fs::read(kept[0].path()).unwrap(), b"damaged candidate");
        assert!(!apply_pending_restore(&paths).unwrap(), "and does not retry it");
    }

    #[test]
    fn a_damaged_live_database_is_kept_and_the_restore_still_applies() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().join("profile"));
        paths.ensure().unwrap();
        let live = database(&paths.db, "backup content");
        let backup = create(&live, &paths.backups).unwrap();
        stage_restore(&live, &paths, &backup, migrations::latest_version()).unwrap();
        drop(live);
        // The reason for restoring: the live file no longer verifies.
        std::fs::write(&paths.db, b"damaged live database").unwrap();
        assert!(apply_pending_restore(&paths).unwrap());
        assert_eq!(marker(&paths.db), "\"backup content\"");
        let kept: Vec<_> = std::fs::read_dir(&paths.root).unwrap().flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with("before-restore-unverified-")).collect();
        assert_eq!(kept.len(), 1);
        assert_eq!(std::fs::read(kept[0].path()).unwrap(), b"damaged live database");
        assert!(!journal_path(&paths).exists());
    }

    #[test]
    fn interrupted_restore_recovers_previous_database_before_startup() {
        for leave_main in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let paths = AppPaths::at(dir.path().join("profile"));
            paths.ensure().unwrap();
            drop(database(&paths.db, "previous"));
            let keep = next_backup_path(&paths.backups, true);
            snapshot_validated(&paths.db, &keep, migrations::latest_version()).unwrap();
            let journal = RestoreJournal { previous_backup: Some(keep.file_name().unwrap().to_string_lossy().into_owned()) };
            atomic_write(&journal_path(&paths), &serde_json::to_vec(&journal).unwrap()).unwrap();
            std::fs::remove_file(&paths.db).unwrap();
            if leave_main { std::fs::write(&paths.db, b"incomplete replacement").unwrap(); }
            assert!(!apply_pending_restore(&paths).unwrap());
            assert_eq!(marker(&paths.db), "\"previous\"");
            assert!(!journal_path(&paths).exists());
        }
    }

    #[test]
    fn retained_backups_protect_body_and_background_and_fail_closed() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().join("profile"));
        paths.ensure().unwrap();
        let live = database(&paths.db, "live");
        let body = "a".repeat(64);
        let background = "b".repeat(64);
        live.execute("INSERT INTO notes(doc,content_text,created_at,updated_at,bg_hash) VALUES ('{}','',1,1,?1)", [&background]).unwrap();
        live.execute("INSERT INTO note_blobs VALUES (1,?1)", [&body]).unwrap();
        let snapshot = create(&live, &paths.backups).unwrap();
        live.execute("DELETE FROM note_blobs", []).unwrap();
        live.execute("DELETE FROM notes", []).unwrap();
        assert_eq!(referenced_blobs(&paths.backups).unwrap(), [body, background].into());
        assert_eq!(missing_images(&snapshot, &paths).unwrap(), 2);
        std::fs::write(paths.backups.join("pebblenote-broken.db"), b"broken").unwrap();
        assert!(referenced_blobs(&paths.backups).is_err());
    }

    #[test]
    fn backup_preserves_transparency_and_settings_and_reports_missing_gif_sidecar() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().join("profile")); paths.ensure().unwrap();
        let live = database(&paths.db, "live");
        let gif = crate::imaging::test_gif(&[[255, 0, 0, 255], [0, 255, 0, 255]]);
        let rgba = crate::imaging::decode(&gif).unwrap();
        let hash = crate::imaging::content_hash(&gif, &rgba);
        let store = crate::blob::BlobStore::new(&paths);
        store.put_original(&hash, &crate::imaging::encode_png(&rgba).unwrap()).unwrap();
        store.put_gif(&hash, &gif).unwrap();
        let note = crate::db::notes::create(&live, &crate::db::notes::NewNote { at: 1, bg_transparent: true, ..Default::default() }).unwrap();
        crate::db::settings::add_note_background(&live, &hash).unwrap();
        crate::db::settings::set(&live, crate::db::settings::DEFAULT_NOTE_TRANSPARENT, &true).unwrap();
        let snapshot = create(&live, &paths.backups).unwrap();
        assert_eq!(referenced_blobs(&paths.backups).unwrap(), [hash.clone()].into());
        assert_eq!(missing_images(&snapshot, &paths).unwrap(), 0);
        std::fs::remove_file(store.gif(&hash)).unwrap();
        assert_eq!(missing_images(&snapshot, &paths).unwrap(), 1, "a static fallback cannot replace a missing animation");
        let restored = Connection::open(&snapshot).unwrap();
        assert!(crate::db::notes::get(&restored, note.id).unwrap().unwrap().bg_transparent);
        assert!(crate::db::settings::default_note_transparent(&restored).unwrap());
        assert_eq!(crate::db::settings::note_backgrounds(&restored).unwrap(), vec![hash]);
    }

    #[test]
    fn backup_status_records_success_and_io_failure() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source.db");
        let conn = database(&source, "source");
        let backups = dir.path().join("backups");
        create(&conn, &backups).unwrap();
        assert!(status(&backups).last_success_ms.is_some());
        assert!(status(&backups).last_error.is_none());
        let blocked = dir.path().join("blocked");
        std::fs::write(&blocked, b"file blocks directory").unwrap();
        assert!(create(&conn, &blocked).is_err());
        assert!(status(&blocked).last_failure_ms.is_some());
        assert!(status(&blocked).last_error.is_some());
    }

    #[test]
    fn same_second_rotation_keeps_the_newest_sequence() {
        let dir = tempfile::tempdir().unwrap();
        let first = dir.path().join("pebblenote-20261019-120000.db");
        std::fs::write(&first, b"first").unwrap();
        for sequence in 1..=7 {
            std::fs::write(dir.path().join(format!("pebblenote-20261019-120000-{sequence:04}.db")), b"later").unwrap();
        }
        rotate(dir.path(), false, KEEP);
        assert!(!first.exists());
        assert_eq!(list(dir.path())[0].name, "pebblenote-20261019-120000-0007.db");
    }

    #[test]
    fn first_profile_interruption_keeps_restored_database_or_stops_without_one() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().join("profile"));
        paths.ensure().unwrap();
        let journal = RestoreJournal { previous_backup: None };
        atomic_write(&journal_path(&paths), &serde_json::to_vec(&journal).unwrap()).unwrap();
        assert!(apply_pending_restore(&paths).is_err());
        assert!(!paths.db.exists());
        assert!(journal_path(&paths).exists());
        drop(database(&paths.db, "restored"));
        assert!(!apply_pending_restore(&paths).unwrap());
        assert_eq!(marker(&paths.db), "\"restored\"");
    }

    #[test]
    fn unreadable_backup_directory_is_not_an_empty_reference_set() {
        let dir = tempfile::tempdir().unwrap();
        let blocked = dir.path().join("backups");
        std::fs::write(&blocked, b"not a directory").unwrap();
        assert!(referenced_blobs(&blocked).is_err());
        assert!(referenced_blobs(&dir.path().join("missing")).is_err());
    }
}
