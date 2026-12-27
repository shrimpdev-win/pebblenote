use std::path::{Path, PathBuf};
use std::io::{Read, Write};

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};

const DIR_NAME: &str = "PebbleNote";
const LEGACY_DIR_NAMES: &[&str] = &["MemoMaster", "MemoManager"];
const DB_NAME: &str = "pebblenote.db";
const LEGACY_DB_NAMES: &[&str] = &["memomaster.db", "memomanager.db"];
const LEGACY_LOG_NAMES: &[&str] = &["memomaster.log", "memomanager.log"];
const BACKUP_PREFIX: &str = "pebblenote-";
const LEGACY_BACKUP_PREFIXES: &[&str] = &["memomaster-", "memomanager-"];

/// Computing paths has no side effects. Migration is explicitly run after profile ownership.
#[derive(Debug, Clone)]
pub struct AppPaths {
    pub root: PathBuf,
    pub db: PathBuf,
    pub blobs: PathBuf,
    pub thumbs: PathBuf,
    pub previews: PathBuf,
    pub backups: PathBuf,
    pub logs: PathBuf,
}

/// Where a redirected copy of `path` lives for a packaged app, if `path` is under %APPDATA%.
/// Windows sends a packaged desktop app's writes there; other processes see only that copy.
fn package_redirect(path: &Path, appdata: &Path, local_appdata: &Path, family: &str) -> Option<PathBuf> {
    let rest = path.strip_prefix(appdata).ok()?;
    Some(local_appdata.join("Packages").join(family).join("LocalCache").join("Roaming").join(rest))
}

/// The path other apps must be given for one of our files or folders (PRD-0.2 A-11): for an
/// MSIX install, the redirected copy when it exists; otherwise the path itself.
pub fn external(path: &Path) -> PathBuf {
    let redirected = crate::msix::package_family_name().and_then(|family| {
        let appdata = PathBuf::from(std::env::var_os("APPDATA")?);
        let local = PathBuf::from(std::env::var_os("LOCALAPPDATA")?);
        package_redirect(path, &appdata, &local, &family)
    });
    match redirected {
        Some(candidate) if candidate.exists() => candidate,
        _ => path.to_path_buf(),
    }
}

impl AppPaths {
    pub fn resolve() -> AppResult<Self> {
        let appdata = std::env::var_os("APPDATA")
            .ok_or_else(|| AppError::Other("APPDATA is not set".into()))?;
        Ok(Self::resolve_in(&PathBuf::from(appdata)))
    }

    pub fn resolve_in(appdata: &Path) -> Self {
        Self::at(appdata.join(DIR_NAME))
    }

    pub fn at(root: PathBuf) -> Self {
        Self {
            db: root.join(DB_NAME),
            blobs: root.join("blobs"),
            thumbs: root.join("thumbs"),
            previews: root.join("previews"),
            backups: root.join("backups"),
            logs: root.join("logs"),
            root,
        }
    }

    pub fn ensure(&self) -> AppResult<()> {
        for dir in [&self.root, &self.blobs, &self.thumbs, &self.previews, &self.backups, &self.logs] {
            std::fs::create_dir_all(dir)?;
        }
        Ok(())
    }

    pub fn migrate_legacy(&self) -> AppResult<MigrationReport> {
        migrate_legacy(self)
    }
}

#[derive(Default, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationReport {
    pub source: Option<String>,
    /// Sources are deliberately retained for recovery; never merged with a different database.
    pub preserved_sources: Vec<String>,
}

#[derive(Serialize, Deserialize)]
struct MigrationJournal {
    source_dir: String,
    db_name: String,
    /// Written before publishing the DB so an interrupted final rename is identifiable.
    ready_to_publish: bool,
}

fn same_file_bytes(a: &Path, b: &Path) -> AppResult<bool> {
    if std::fs::metadata(a)?.len() != std::fs::metadata(b)?.len() { return Ok(false); }
    let (mut a, mut b) = (std::fs::File::open(a)?, std::fs::File::open(b)?);
    let (mut left, mut right) = ([0u8; 64 * 1024], [0u8; 64 * 1024]);
    loop {
        let n = a.read(&mut left)?;
        if n == 0 { return Ok(true); }
        b.read_exact(&mut right[..n])?;
        if left[..n] != right[..n] { return Ok(false); }
    }
}

fn copy_verified(source: &Path, target: &Path) -> AppResult<()> {
    if target.exists() {
        if same_file_bytes(source, target)? { return Ok(()); }
        return Err(AppError::Other(format!("Migration conflict: {} differs from {}; both files were preserved", source.display(), target.display())));
    }
    let parent = target.parent().ok_or_else(|| AppError::Other("Missing migration target parent".into()))?;
    std::fs::create_dir_all(parent)?;
    let temporary = crate::recovery::unique_path(parent, "migration-copy", "tmp");
    let result: AppResult<()> = (|| {
        let mut input = std::fs::File::open(source)?;
        let mut output = std::fs::OpenOptions::new().write(true).create_new(true).open(&temporary)?;
        std::io::copy(&mut input, &mut output)?;
        output.flush()?;
        output.sync_all()?;
        drop(output);
        if !same_file_bytes(source, &temporary)? {
            return Err(AppError::Other(format!("Migration verification failed: {}", source.display())));
        }
        std::fs::rename(&temporary, target)?;
        Ok(())
    })();
    if result.is_err() { let _ = crate::recovery::remove_if_exists(&temporary); }
    result
}

fn copy_tree(source: &Path, target: &Path) -> AppResult<()> {
    if !source.exists() { return Ok(()); }
    std::fs::create_dir_all(target)?;
    for entry in std::fs::read_dir(source)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        if kind.is_symlink() { return Err(AppError::Other(format!("Migration does not follow links: {}", entry.path().display()))); }
        let to = target.join(entry.file_name());
        if kind.is_dir() { copy_tree(&entry.path(), &to)?; }
        else if kind.is_file() { copy_verified(&entry.path(), &to)?; }
    }
    Ok(())
}

fn migration_sources(paths: &AppPaths) -> Vec<(String, String)> {
    let mut sources = Vec::new();
    for directory in std::iter::once(DIR_NAME).chain(LEGACY_DIR_NAMES.iter().copied()) {
        let root = paths.root.parent().unwrap_or(&paths.root).join(directory);
        for database in LEGACY_DB_NAMES {
            if root.join(database).is_file() { sources.push((directory.to_string(), database.to_string())); break; }
        }
    }
    sources
}

/// Copy, verify, then publish DB last. Originals are retained and retries are idempotent.
fn migrate_legacy(paths: &AppPaths) -> AppResult<MigrationReport> {
    let journal_path = paths.root.join("migration-pending.json");
    let completed_path = paths.root.join("migration-completed.json");
    let sources = migration_sources(paths);
    let preserved_sources = sources.iter().map(|(dir, db)| paths.root.parent().unwrap_or(&paths.root).join(dir).join(db).display().to_string()).collect();
    let report = MigrationReport { source: None, preserved_sources };
    if !journal_path.exists() && paths.db.exists() { return Ok(report); }
    let mut journal: MigrationJournal = if journal_path.exists() {
        serde_json::from_slice(&std::fs::read(&journal_path)?)?
    } else {
        let Some((source_dir, db_name)) = sources.first() else { return Ok(report) };
        let journal = MigrationJournal { source_dir: source_dir.clone(), db_name: db_name.clone(), ready_to_publish: false };
        crate::recovery::atomic_write(&journal_path, &serde_json::to_vec(&journal)?)?;
        journal
    };
    if !(journal.source_dir == DIR_NAME || LEGACY_DIR_NAMES.contains(&journal.source_dir.as_str())) || !LEGACY_DB_NAMES.contains(&journal.db_name.as_str()) {
        return Err(AppError::Other("Invalid migration record; all source files were preserved".into()));
    }
    let source = paths.root.parent().ok_or_else(|| AppError::Other("Missing profile parent".into()))?.join(&journal.source_dir);
    let report = MigrationReport { source: Some(source.display().to_string()), ..report };
    let candidate = paths.root.join("migration-candidate.db");
    if paths.db.exists() {
        if !journal.ready_to_publish || candidate.exists() {
            return Err(AppError::Other(format!("Migration target already exists; original data remains in {}", source.display())));
        }
        // Interrupted after the final atomic rename. No worker has been started yet.
        crate::backup::validate_candidate(&paths.db, crate::db::migrations::latest_version())?;
    } else {
        // Deny concurrent writers, including an older application that does not know profile.lock.
        // Read-only SQLite snapshotting is compatible with this handle.
        let mut options = std::fs::OpenOptions::new();
        options.read(true);
        #[cfg(windows)] { use std::os::windows::fs::OpenOptionsExt; options.share_mode(1); }
        let _source_guard = options.open(source.join(&journal.db_name))?;
        // Assets are copied before taking the DB snapshot; retry incomplete copies, never trust DB existence alone.
        for directory in ["blobs", "thumbs", "previews"] {
            if source != paths.root { copy_tree(&source.join(directory), &paths.root.join(directory))?; }
        }
        let backups = source.join("backups");
        if backups.exists() {
            for entry in std::fs::read_dir(backups)? {
                let entry = entry?;
                if !entry.file_type()?.is_file() { continue; }
                let name = entry.file_name().to_string_lossy().into_owned();
                let renamed = LEGACY_BACKUP_PREFIXES.iter().find_map(|prefix| name.strip_prefix(prefix)).map(|rest| format!("{BACKUP_PREFIX}{rest}")).unwrap_or(name);
                let target = paths.backups.join(renamed);
                if entry.path() != target { copy_verified(&entry.path(), &target)?; }
            }
        }
        for log_name in LEGACY_LOG_NAMES {
            let legacy_log = source.join("logs").join(log_name);
            let target = paths.logs.join(log_name);
            if legacy_log.exists() && legacy_log != target { copy_verified(&legacy_log, &target)?; }
        }
        crate::recovery::remove_if_exists(&candidate)?;
        crate::backup::snapshot_validated(&source.join(&journal.db_name), &candidate, crate::db::migrations::latest_version())?;
        journal.ready_to_publish = true;
        crate::recovery::atomic_write(&journal_path, &serde_json::to_vec(&journal)?)?;
        std::fs::rename(&candidate, &paths.db)?;
    }
    crate::recovery::atomic_write(&completed_path, &serde_json::to_vec(&report)?)?;
    crate::recovery::remove_if_exists(&journal_path)?;
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use r2d2_sqlite::rusqlite::Connection;

    #[test]
    fn packaged_paths_map_to_the_package_local_cache() {
        let appdata = Path::new(r"C:\Users\u\AppData\Roaming");
        let local = Path::new(r"C:\Users\u\AppData\Local");
        let family = "PebbleNote_abc123";
        assert_eq!(
            package_redirect(&appdata.join(r"PebbleNote\blobs\ab\x.png"), appdata, local, family),
            Some(PathBuf::from(r"C:\Users\u\AppData\Local\Packages\PebbleNote_abc123\LocalCache\Roaming\PebbleNote\blobs\ab\x.png"))
        );
        assert_eq!(package_redirect(Path::new(r"D:\Elsewhere\x.png"), appdata, local, family), None);
        // Outside a package (tests, NSIS) the path is returned unchanged.
        let here = std::env::temp_dir();
        assert_eq!(external(&here), here);
    }

    fn legacy_database(path: &Path, marker: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut conn = Connection::open(path).unwrap();
        crate::db::migrations::run(&mut conn).unwrap();
        conn.execute("INSERT INTO settings VALUES ('marker', ?1)", [format!("\"{marker}\"")]).unwrap();
    }

    fn marker(path: &Path) -> String {
        Connection::open(path).unwrap().query_row("SELECT value FROM settings WHERE key='marker'", [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn resolving_paths_does_not_modify_legacy_data() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("MemoMaster").join("memomaster.db");
        legacy_database(&source, "source");
        let paths = AppPaths::resolve_in(dir.path());
        assert!(source.exists());
        assert!(!paths.root.exists());
    }

    #[test]
    fn migration_verifies_data_and_keeps_recovery_originals() {
        use crate::{blob::BlobStore, db::{clips, notes}, imaging};
        use r2d2_sqlite::rusqlite::params;

        let dir = tempfile::tempdir().unwrap();
        let legacy = dir.path().join("MemoMaster");
        let legacy_paths = AppPaths::at(legacy.clone());
        legacy_paths.ensure().unwrap();
        let source_db = legacy.join("memomaster.db");
        // Exercise an actual older schema: candidate validation must migrate only the copy.
        let source = Connection::open(&source_db).unwrap();
        source.execute_batch(include_str!("db/migrations/0001_init.sql")).unwrap();
        source.execute_batch(include_str!("db/migrations/0002_note_title_markdown.sql")).unwrap();
        source.execute_batch(include_str!("db/migrations/0003_note_background.sql")).unwrap();
        source.pragma_update(None, "user_version", 3).unwrap();
        let source_store = BlobStore::new(&legacy_paths);
        let mut hashes = Vec::new();
        for color in [[220, 20, 30, 255], [20, 190, 40, 255], [30, 40, 210, 255]] {
            let rgba = image::RgbaImage::from_pixel(4, 3, image::Rgba(color));
            let hash = imaging::pixel_hash(&rgba);
            source_store.put_original(&hash, &imaging::encode_png(&rgba).unwrap()).unwrap();
            source_store.put_derivatives(&hash, &rgba).unwrap();
            hashes.push(hash);
        }
        let body = "이관 전 원문: 회의 메모와 이미지";
        let doc = serde_json::json!({"type":"doc","content":[
            {"type":"paragraph","content":[{"type":"text","text":body}]},
            {"type":"image","attrs":{"src":format!("http://mmblob.localhost/orig/{}", hashes[0])}}
        ]}).to_string();
        let markdown = format!("{body}\n![첨부](mmblob://orig/{})", hashes[0]);
        source.execute("INSERT INTO notes(id,doc,content_text,title,content_md,color,x,y,w,h,monitor,
            always_on_top,visible,z,created_at,updated_at,bg_hash,bg_tint,bg_blur,bg_pos)
            VALUES(41,?1,?2,'원본 제목',?3,'blue',-150,220,320,260,'display-a',1,0,7,100,200,?4,72,1,35)",
            params![doc, body, markdown, hashes[1]]).unwrap();
        source.execute("INSERT INTO note_blobs(note_id,blob_hash) VALUES(41,?1)", [&hashes[0]]).unwrap();
        source.execute("INSERT INTO clips(id,kind,text,blob_hash,width,height,byte_size,hash,source_exe,
            source_title,pinned,copy_count,use_count,created_at,last_used_at)
            VALUES(91,'image','원본 이미지',?1,4,3,?2,?3,'legacy.exe','원본 창',1,3,2,300,400)",
            params![hashes[2], std::fs::metadata(source_store.original(&hashes[2])).unwrap().len() as i64, format!("i:{}", hashes[2])]).unwrap();
        source.execute("INSERT INTO settings(key,value) VALUES('marker','\"source\"'),('locale','\"ko\"'),('retention',?1)",
            [r#"{"days":45,"keepPinned":true}"#]).unwrap();
        // Read the v3 fixture through its own schema, not the current Note projection
        // (which now requires v7 columns). The migrated copy gains opaque mode and
        // a singleton choice while retaining the exact existing selected image.
        let before_note = source.query_row("SELECT id,doc,content_text,color,x,y,w,h,monitor,always_on_top,
            visible,z,created_at,updated_at,deleted_at,title,content_md,bg_hash,bg_tint,bg_blur,bg_pos
            FROM notes WHERE id=41", [], |row| Ok(serde_json::json!({
                "id": row.get::<_, i64>(0)?, "doc": row.get::<_, String>(1)?,
                "contentText": row.get::<_, String>(2)?, "color": row.get::<_, String>(3)?,
                "x": row.get::<_, Option<i32>>(4)?, "y": row.get::<_, Option<i32>>(5)?,
                "w": row.get::<_, u32>(6)?, "h": row.get::<_, u32>(7)?,
                "monitor": row.get::<_, Option<String>>(8)?, "alwaysOnTop": row.get::<_, bool>(9)?,
                "visible": row.get::<_, bool>(10)?, "z": row.get::<_, i64>(11)?,
                "createdAt": row.get::<_, i64>(12)?, "updatedAt": row.get::<_, i64>(13)?,
                "deletedAt": row.get::<_, Option<i64>>(14)?, "title": row.get::<_, String>(15)?,
                "contentMd": row.get::<_, String>(16)?, "bgHash": row.get::<_, Option<String>>(17)?,
                "bgTint": row.get::<_, u8>(18)?, "bgBlur": row.get::<_, bool>(19)?,
                "bgPos": row.get::<_, u8>(20)?, "bgTransparent": false, "images": [hashes[0].clone()],
                "bgChoices": [hashes[1].clone()], "bgOpacity": 100, "desk": false, "bgLocked": false, "editLocked": false
            }))).unwrap();
        // Read the v3 clip fixture directly rather than via clips::get (which now queries
        // the v17 clip_tags table). The migrated clip starts with an empty tag list.
        let before_clip = source.query_row("SELECT id,kind,substr(text,1,400),blob_hash,width,height,is_capture,
            origin_url,source_exe,source_title,pinned,copy_count,use_count,byte_size,created_at,last_used_at,
            html IS NOT NULL FROM clips WHERE id=91", [], |row| Ok(serde_json::json!({
                "id": row.get::<_, i64>(0)?, "kind": row.get::<_, String>(1)?,
                "preview": row.get::<_, Option<String>>(2)?, "blobHash": row.get::<_, Option<String>>(3)?,
                "width": row.get::<_, Option<u32>>(4)?, "height": row.get::<_, Option<u32>>(5)?,
                "isCapture": row.get::<_, bool>(6)?, "originUrl": row.get::<_, Option<String>>(7)?,
                "sourceExe": row.get::<_, Option<String>>(8)?, "sourceTitle": row.get::<_, Option<String>>(9)?,
                "pinned": row.get::<_, bool>(10)?, "copyCount": row.get::<_, i64>(11)?,
                "useCount": row.get::<_, i64>(12)?, "byteSize": row.get::<_, i64>(13)?,
                "createdAt": row.get::<_, i64>(14)?, "lastUsedAt": row.get::<_, i64>(15)?,
                "hasHtml": row.get::<_, bool>(16)?, "tagIds": []
            }))).unwrap();
        let settings = |conn: &Connection| -> Vec<(String, String)> {
            conn.prepare("SELECT key,value FROM settings ORDER BY key").unwrap()
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().collect::<Result<_,_>>().unwrap()
        };
        let before_settings = settings(&source);
        drop(source);
        let source_bytes = std::fs::read(&source_db).unwrap();
        std::fs::write(legacy.join("logs/memomaster.log"), b"log").unwrap();
        std::fs::copy(&source_db, legacy.join("backups/memomaster-20261019-120000.db")).unwrap();
        let paths = AppPaths::resolve_in(dir.path());
        paths.ensure().unwrap();
        let report = paths.migrate_legacy().unwrap();
        assert_eq!(marker(&paths.db), "\"source\"");
        let pool = crate::db::open(&paths.db).unwrap();
        let migrated = pool.get().unwrap();
        assert_eq!(migrated.pragma_query_value(None, "user_version", |r| r.get::<_,i64>(0)).unwrap(), crate::db::migrations::latest_version());
        assert_eq!(serde_json::to_value(notes::get(&migrated, 41).unwrap().unwrap()).unwrap(), before_note);
        assert_eq!(serde_json::to_value(clips::get(&migrated, 91).unwrap().unwrap()).unwrap(), before_clip);
        // Migration 9 adds the existing-install values (PRD-0.2 C-01/C-03); nothing else changes.
        let added = [("max_items", "100"), ("onboarding_done", "true"), ("retention_days", "3")];
        let (kept, extra): (Vec<_>, Vec<_>) = settings(&migrated).into_iter().partition(|(key, _)| !added.iter().any(|(k, _)| k == key));
        assert_eq!(kept, before_settings);
        assert_eq!(extra, added.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect::<Vec<_>>());
        for (table, expected) in [("notes",1), ("clips",1), ("note_blobs",1), ("settings",6)] {
            assert_eq!(migrated.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get::<_,i64>(0)).unwrap(), expected);
        }
        assert_eq!(migrated.query_row("SELECT count(*) FROM notes_fts WHERE notes_fts MATCH '\"회의 메모\"'", [], |r| r.get::<_,i64>(0)).unwrap(), 1);
        assert_eq!(migrated.query_row("SELECT count(*) FROM clips_fts WHERE clips_fts MATCH '이미지'", [], |r| r.get::<_,i64>(0)).unwrap(), 1);
        let store = BlobStore::new(&paths);
        for hash in &hashes {
            for (original, copied) in [
                (source_store.original(hash), store.original(hash)),
                (source_store.thumb(hash), store.thumb(hash)),
                (source_store.preview(hash), store.preview(hash)),
            ] {
                let bytes = std::fs::read(copied).unwrap();
                assert_eq!(bytes, std::fs::read(original).unwrap());
                assert_eq!(imaging::decode(&bytes).unwrap().dimensions(), (4, 3));
            }
        }
        assert_eq!(std::fs::read(paths.logs.join("memomaster.log")).unwrap(), b"log");
        assert_eq!(std::fs::read(paths.backups.join("pebblenote-20261019-120000.db")).unwrap(), source_bytes);
        assert_eq!(std::fs::read(&source_db).unwrap(), source_bytes, "source must remain byte-for-byte recoverable");
        assert_eq!(Connection::open(&source_db).unwrap().pragma_query_value(None, "user_version", |r| r.get::<_,i64>(0)).unwrap(), 3);
        assert!(report.source.is_some());
        assert!(paths.root.join("migration-completed.json").exists());
        assert!(!paths.root.join("migration-pending.json").exists());
        assert!(paths.migrate_legacy().unwrap().source.is_none(), "completed migration is idempotent");
    }

    #[cfg(windows)]
    #[test]
    fn locked_blob_aborts_before_database_publication_and_resumes() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let legacy = dir.path().join("MemoMaster");
        legacy_database(&legacy.join("memomaster.db"), "source");
        std::fs::create_dir_all(legacy.join("blobs/ab")).unwrap();
        let image = legacy.join("blobs/ab/image.png");
        std::fs::write(&image, b"image").unwrap();
        let lock = std::fs::OpenOptions::new().read(true).share_mode(0).open(&image).unwrap();
        let paths = AppPaths::resolve_in(dir.path());
        paths.ensure().unwrap();
        assert!(paths.migrate_legacy().is_err());
        assert!(!paths.db.exists());
        assert!(paths.root.join("migration-pending.json").exists());
        assert!(legacy.join("memomaster.db").exists());
        drop(lock);
        paths.migrate_legacy().unwrap();
        assert_eq!(marker(&paths.db), "\"source\"");
        assert_eq!(std::fs::read(paths.blobs.join("ab/image.png")).unwrap(), b"image");
    }

    #[cfg(windows)]
    #[test]
    fn active_legacy_wal_writer_is_not_migrated() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("MemoMaster/memomaster.db");
        legacy_database(&source, "active");
        let writer = Connection::open(&source).unwrap();
        writer.pragma_update(None, "journal_mode", "WAL").unwrap();
        writer.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
        writer.execute("UPDATE settings SET value='\"in-wal\"' WHERE key='marker'", []).unwrap();
        assert!(source.with_extension("db-wal").exists());
        let paths = AppPaths::resolve_in(dir.path());
        paths.ensure().unwrap();
        assert!(paths.migrate_legacy().is_err());
        assert!(!paths.db.exists());
        writer.execute("UPDATE settings SET value='\"still-writable\"' WHERE key='marker'", []).unwrap();
        drop(writer);
        paths.migrate_legacy().unwrap();
        assert_eq!(marker(&paths.db), "\"still-writable\"");
    }

    #[test]
    fn conflicting_assets_are_preserved_and_do_not_publish_database() {
        let dir = tempfile::tempdir().unwrap();
        let legacy = dir.path().join("MemoMaster");
        legacy_database(&legacy.join("memomaster.db"), "source");
        std::fs::create_dir_all(legacy.join("blobs/ab")).unwrap();
        std::fs::write(legacy.join("blobs/ab/image.png"), b"source").unwrap();
        let paths = AppPaths::resolve_in(dir.path());
        paths.ensure().unwrap();
        std::fs::create_dir_all(paths.blobs.join("ab")).unwrap();
        std::fs::write(paths.blobs.join("ab/image.png"), b"destination").unwrap();
        assert!(paths.migrate_legacy().is_err());
        assert_eq!(std::fs::read(paths.blobs.join("ab/image.png")).unwrap(), b"destination");
        assert!(!paths.db.exists());
    }

    #[test]
    fn two_legacy_profiles_are_not_merged_and_existing_database_wins() {
        let dir = tempfile::tempdir().unwrap();
        legacy_database(&dir.path().join("MemoMaster/memomaster.db"), "first");
        legacy_database(&dir.path().join("MemoManager/memomanager.db"), "second");
        let paths = AppPaths::resolve_in(dir.path());
        paths.ensure().unwrap();
        let report = paths.migrate_legacy().unwrap();
        assert_eq!(marker(&paths.db), "\"first\"");
        assert_eq!(report.preserved_sources.len(), 2);
        paths.migrate_legacy().unwrap();
        assert_eq!(marker(&paths.db), "\"first\"");
        assert_eq!(marker(&dir.path().join("MemoManager/memomanager.db")), "\"second\"");
    }

    #[test]
    fn interrupted_final_publication_is_completed_without_recopied_database() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::resolve_in(dir.path());
        paths.ensure().unwrap();
        legacy_database(&paths.db, "published");
        let journal = MigrationJournal { source_dir: "MemoMaster".into(), db_name: "memomaster.db".into(), ready_to_publish: true };
        crate::recovery::atomic_write(&paths.root.join("migration-pending.json"), &serde_json::to_vec(&journal).unwrap()).unwrap();
        paths.migrate_legacy().unwrap();
        assert_eq!(marker(&paths.db), "\"published\"");
        assert!(!paths.root.join("migration-pending.json").exists());
    }
}
