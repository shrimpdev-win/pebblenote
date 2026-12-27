//! Native recovery checkpoints, independent of WebView's delayed localStorage flush.
//! Callers hold storage::lock before reading/writing journals and the corresponding DB.
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{LazyLock, Mutex};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::db::notes::{Content, NoteIdentity};
use crate::error::{AppError, AppResult};
use crate::paths::AppPaths;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Draft {
    pub version: u8,
    pub title: String,
    pub doc: String,
    pub text: String,
    pub markdown: String,
    pub blobs: Vec<String>,
    pub at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Checkpoint {
    pub note_id: i64,
    pub note_created_at: i64,
    pub session: String,
    pub revision: u64,
    pub fingerprint: String,
    pub draft: Draft,
}

#[derive(Serialize)]
pub struct Receipt { pub fingerprint: String }

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryState {
    pub checkpoint: Option<Checkpoint>,
    /// Local browser records at/before a committed native checkpoint are stale.
    /// None forbids browser fallback after restore or an identity change.
    pub local_after: Option<i64>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Commit { note_id: i64, note_created_at: i64, at: i64, #[serde(default)] retired: bool }

#[derive(Default)]
struct Session { id: String, revision: u64, fingerprint: String }
static SESSIONS: LazyLock<Mutex<HashMap<PathBuf, Session>>> = LazyLock::new(Default::default);

fn error(message: impl Into<String>) -> AppError { AppError::Other(message.into()) }
fn directory(paths: &AppPaths) -> PathBuf { paths.root.join("drafts") }
fn file(paths: &AppPaths, id: i64) -> PathBuf { directory(paths).join(format!("{id}.json")) }
fn commit_file(paths: &AppPaths, id: i64) -> PathBuf { paths.root.join("draft-commits").join(format!("{id}.json")) }

/// Why a journal record could not be used: I/O that may succeed later (a scanner holding the
/// file, permissions) or a record that is not valid for this app version (damaged, or written
/// by a newer version). Only the second kind is set aside automatically.
enum Unreadable {
    Io(AppError),
    Invalid(String),
}

impl From<std::io::Error> for Unreadable {
    fn from(error: std::io::Error) -> Self { Unreadable::Io(error.into()) }
}

fn parse_commit(paths: &AppPaths, id: i64) -> Result<Option<Commit>, Unreadable> {
    let target = commit_file(paths, id);
    let size = match std::fs::metadata(&target) {
        Ok(metadata) => metadata.len(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    if size > 1024 { return Err(Unreadable::Invalid("Invalid native checkpoint commit marker".into())); }
    let marker: Commit = serde_json::from_slice(&std::fs::read(target)?)
        .map_err(|cause| Unreadable::Invalid(format!("Invalid native checkpoint commit marker: {cause}")))?;
    if marker.note_id != id || marker.at < 0 { return Err(Unreadable::Invalid("Invalid native checkpoint commit identity".into())); }
    Ok(Some(marker))
}

fn read_commit(paths: &AppPaths, id: i64) -> AppResult<Option<Commit>> {
    parse_commit(paths, id).map_err(|e| match e {
        Unreadable::Io(e) => e,
        Unreadable::Invalid(cause) => error(format!("{cause}; original preserved")),
    })
}

/// Moves an unusable record into `draft-recovery`, where it stays for manual recovery, so a
/// single damaged file cannot block loading, saving or closing its note (PRD-0.2 A-03).
fn set_aside_returning(paths: &AppPaths, path: &std::path::Path, kind: &str, cause: &str) -> AppResult<PathBuf> {
    let recovery = paths.root.join("draft-recovery");
    std::fs::create_dir_all(&recovery)?;
    let kept = crate::recovery::unique_path(&recovery, kind, "json");
    std::fs::rename(path, &kept)?;
    log::warn!("set aside {kind} record {} -> {}: {cause}", path.display(), kept.display());
    Ok(kept)
}

fn set_aside(paths: &AppPaths, path: &std::path::Path, kind: &str, cause: &str) -> AppResult<()> {
    set_aside_returning(paths, path, kind, cause).map(|_| ())
}

/// Copies an unusable record into `draft-recovery` while leaving the original in place, so if
/// replacing the original fails, startup still observes the original corrupt state (fail closed).
fn copy_aside(paths: &AppPaths, path: &std::path::Path, kind: &str, cause: &str) -> AppResult<PathBuf> {
    let recovery = paths.root.join("draft-recovery");
    std::fs::create_dir_all(&recovery)?;
    let kept = crate::recovery::unique_path(&recovery, kind, "json");
    let result: AppResult<()> = (|| {
        let mut src = std::fs::File::open(path)?;
        let mut dst = std::fs::OpenOptions::new().write(true).create_new(true).open(&kept)?;
        std::io::copy(&mut src, &mut dst)?;
        dst.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = crate::recovery::remove_if_exists(&kept);
    }
    result?;
    log::warn!("preserved {kind} record {} -> {}: {cause}", path.display(), kept.display());
    Ok(kept)
}

fn fingerprint(title: &str, content: &Content<'_>) -> AppResult<String> {
    let title: String = title.trim().chars().take(crate::db::notes::MAX_TITLE_CHARS).collect();
    let blobs: BTreeSet<_> = content.blobs.iter().collect();
    let bytes = serde_json::to_vec(&(title, content.doc, content.text, content.markdown, blobs))?;
    Ok(hex::encode(Sha256::digest(bytes)))
}

impl Draft {
    fn content(&self) -> Content<'_> {
        Content { doc: &self.doc, text: &self.text, markdown: &self.markdown, blobs: &self.blobs }
    }

    fn fingerprint(&self) -> AppResult<String> {
        let max = crate::export::MAX_DOC_BYTES;
        if self.version != 1 || self.at < 0 || self.title.chars().count() > 100
            || self.doc.len() > max || self.text.len() > max || self.markdown.len() > max || self.blobs.len() > 4096 {
            return Err(error("Invalid native note checkpoint limits"));
        }
        let referenced = crate::export::document_images(&self.doc)?;
        if referenced != self.blobs.iter().cloned().collect()
            || self.blobs.iter().any(|hash| !crate::blob::is_valid_hash(hash)) {
            return Err(error("Invalid native note checkpoint image references"));
        }
        fingerprint(&self.title, &self.content())
    }
}

fn parse_path(path: &std::path::Path) -> Result<Option<Checkpoint>, Unreadable> {
    let metadata = match std::fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    // JSON escaping can expand the three bounded strings sixfold.
    if !metadata.is_file() || metadata.len() > (crate::export::MAX_DOC_BYTES * 20) as u64 {
        return Err(Unreadable::Invalid("not a file or over the size limit".into()));
    }
    let bytes = std::fs::read(path)?;
    let checkpoint: Checkpoint = serde_json::from_slice(&bytes).map_err(|e| Unreadable::Invalid(e.to_string()))?;
    let valid_fingerprint = checkpoint.draft.fingerprint().is_ok_and(|f| f == checkpoint.fingerprint);
    if checkpoint.note_id <= 0 || checkpoint.revision == 0 || checkpoint.session.is_empty()
        || checkpoint.session.len() > 128 || !valid_fingerprint {
        return Err(Unreadable::Invalid("invalid identity or checksum".into()));
    }
    Ok(Some(checkpoint))
}

/// Strict read for collection and purge paths: anything unreadable stops them (fail closed).
fn read_path(path: &std::path::Path) -> AppResult<Option<Checkpoint>> {
    parse_path(path).map_err(|e| match e {
        Unreadable::Io(e) => error(format!("Cannot read native note checkpoint {}; original preserved: {e}", path.display())),
        Unreadable::Invalid(cause) => error(format!("Cannot read native note checkpoint {}; original preserved: {cause}", path.display())),
    })
}

/// The note's own window reads leniently: an invalid record is set aside, I/O errors remain.
fn read_path_or_set_aside(paths: &AppPaths, path: &std::path::Path) -> AppResult<Option<Checkpoint>> {
    match parse_path(path) {
        Ok(checkpoint) => Ok(checkpoint),
        Err(Unreadable::Io(e)) => Err(e),
        Err(Unreadable::Invalid(cause)) => {
            set_aside(paths, path, "unreadable-note", &cause)?;
            Ok(None)
        }
    }
}

/// A fresh mount supersedes any pending checkpoint from an older renderer session.
pub fn open(paths: &AppPaths, note: impl Into<NoteIdentity>, session: &str) -> AppResult<RecoveryState> {
    let note = note.into();
    if session.is_empty() || session.len() > 128 { return Err(error("Invalid native checkpoint session")); }
    let target = file(paths, note.id);
    let checkpoint = read_path_or_set_aside(paths, &target)?;
    // Without a readable watermark, browser drafts cannot be ordered against the database,
    // so they are ignored rather than allowed to overwrite saved content.
    let (commit, watermark_lost) = match parse_commit(paths, note.id) {
        Ok(commit) => (commit, false),
        Err(Unreadable::Io(e)) => return Err(e),
        Err(Unreadable::Invalid(cause)) => {
            set_aside(paths, &commit_file(paths, note.id), "unreadable-commit", &cause)?;
            (None, true)
        }
    };
    let retired = commit.as_ref().is_some_and(|marker| marker.retired);
    let mut local_after = if watermark_lost || paths.root.join("draft-local-invalidated").try_exists()?
        || commit.as_ref().is_some_and(|marker| marker.retired || marker.note_created_at != note.created_at) {
        None
    } else { Some(commit.map_or(0, |marker| marker.at)) };
    let checkpoint = if let Some(checkpoint) = checkpoint {
        if retired || checkpoint.note_id != note.id || checkpoint.note_created_at != note.created_at {
            let recovery = paths.root.join("draft-recovery");
            std::fs::create_dir_all(&recovery)?;
            std::fs::rename(&target, crate::recovery::unique_path(&recovery, "stale-note", "json"))?;
            log::warn!("preserved checkpoint for a retired or different note identity: {}", target.display());
            local_after = None;
            None
        } else { Some(checkpoint) }
    } else { None };
    let mut sessions = SESSIONS.lock().unwrap_or_else(|p| p.into_inner());
    if sessions.get(&target).is_none_or(|active| active.id != session) {
        sessions.insert(target, Session { id: session.into(), ..Default::default() });
    }
    Ok(RecoveryState { checkpoint, local_after })
}

pub fn put(paths: &AppPaths, note: impl Into<NoteIdentity>, session: String, revision: u64, draft: Draft) -> AppResult<Receipt> {
    let note = note.into();
    let target = file(paths, note.id);
    let fingerprint = draft.fingerprint()?;
    let mut sessions = SESSIONS.lock().unwrap_or_else(|p| p.into_inner());
    let active = sessions.get_mut(&target).ok_or_else(|| error("Native note checkpoint session is not open"))?;
    if active.id != session || revision == 0 || revision < active.revision {
        return Err(error("Stale native note checkpoint session or revision"));
    }
    if revision == active.revision {
        if active.fingerprint != fingerprint { return Err(error("Conflicting native note checkpoint revision")); }
        return Ok(Receipt { fingerprint });
    }
    // Never replace an existing recovery record with an unrelated edit: an invalid one is
    // preserved under draft-recovery first, one that cannot be read right now stops here.
    read_path_or_set_aside(paths, &target)?;
    let checkpoint = Checkpoint { note_id: note.id, note_created_at: note.created_at,
        session, revision, fingerprint: fingerprint.clone(), draft };
    crate::recovery::atomic_write(&target, &serde_json::to_vec(&checkpoint)?)?;
    active.revision = revision;
    active.fingerprint = fingerprint.clone();
    Ok(Receipt { fingerprint })
}

/// Handle for a native checkpoint moved into `draft-recovery` before a DB save so the caller
/// can restore it if the subsequent database write fails.
pub struct SupersededDraft {
    original: PathBuf,
    kept: PathBuf,
}

impl SupersededDraft {
    pub fn kept_path(&self) -> &std::path::Path {
        &self.kept
    }

    pub fn restore(self) -> AppResult<()> {
        std::fs::rename(&self.kept, &self.original)?;
        Ok(())
    }
}

/// Before a database save that follows a failed checkpoint (PRD-0.2 A-03): the remaining
/// record is older than the content being saved, and a remaining record always wins on the
/// next load, so it is moved aside (kept for manual recovery). Only the note's current
/// renderer session may do this; if the record cannot be moved, the save must not happen.
#[cfg_attr(not(test), allow(dead_code))]
pub fn supersede_before_save(paths: &AppPaths, id: i64, session: &str) -> AppResult<()> {
    let target = file(paths, id);
    let current = SESSIONS.lock().unwrap_or_else(|p| p.into_inner()).get(&target).is_some_and(|active| active.id == session);
    if !current {
        return Err(error("Stale native note checkpoint session"));
    }
    match std::fs::metadata(&target) {
        Ok(_) => set_aside(paths, &target, "superseded-note", "database save after a failed checkpoint"),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}

/// Like [`supersede_before_save`], but preserves a valid checkpoint for the same note identity
/// when its `draft.at` is strictly newer than `draft_at`, and returns a rollback handle so the
/// caller can restore the previous checkpoint if the database write fails.
pub fn supersede_before_save_for(
    paths: &AppPaths,
    note: impl Into<NoteIdentity>,
    session: &str,
    draft_at: i64,
) -> AppResult<Option<SupersededDraft>> {
    let note = note.into();
    if draft_at < 0 {
        return Err(error("Invalid draft timestamp for failed checkpoint save"));
    }
    let target = file(paths, note.id);
    let current = SESSIONS.lock().unwrap_or_else(|p| p.into_inner()).get(&target).is_some_and(|active| active.id == session);
    if !current {
        return Err(error("Stale native note checkpoint session"));
    }
    match parse_path(&target) {
        Ok(None) => Ok(None),
        Err(Unreadable::Io(e)) => Err(e),
        Ok(Some(checkpoint))
            if checkpoint.note_id == note.id
                && checkpoint.note_created_at == note.created_at
                && checkpoint.draft.at > draft_at =>
        {
            Ok(None)
        }
        Ok(Some(_)) | Err(Unreadable::Invalid(_)) => {
            let kept = set_aside_returning(paths, &target, "superseded-note", "database save after a failed checkpoint")?;
            Ok(Some(SupersededDraft { original: target, kept }))
        }
    }
}

/// Records a commit watermark after a database save whose native checkpoint failed
/// and was superseded, so a stale browser draft whose removal was lost on process
/// death cannot resurrect already-saved content over later edits.
/// When an existing commit file is corrupt, preserves a copy in `draft-recovery` without
/// removing the corrupt file first so a failed replacement keeps `local_after` fail-closed (`None`).
pub fn record_commit_watermark(paths: &AppPaths, note: impl Into<NoteIdentity>, at: i64) -> AppResult<()> {
    record_commit_watermark_with(paths, note, at, crate::recovery::atomic_write)
}

fn record_commit_watermark_with<W>(
    paths: &AppPaths,
    note: impl Into<NoteIdentity>,
    at: i64,
    write: W,
) -> AppResult<()>
where
    W: FnOnce(&std::path::Path, &[u8]) -> AppResult<()>,
{
    let note = note.into();
    if at < 0 { return Err(error("Invalid native checkpoint commit watermark")); }
    let target = commit_file(paths, note.id);
    let (previous, preserved_copy) = match parse_commit(paths, note.id) {
        Ok(commit) => (commit, None),
        Err(Unreadable::Io(e)) => return Err(e),
        Err(Unreadable::Invalid(cause)) => {
            let kept = copy_aside(paths, &target, "unreadable-commit", &cause)?;
            (None, Some(kept))
        }
    };
    let next_at = previous
        .filter(|marker| !marker.retired && marker.note_created_at == note.created_at)
        .map_or(at, |marker| marker.at.max(at));
    let marker = Commit { note_id: note.id, note_created_at: note.created_at, at: next_at, retired: false };
    let bytes = serde_json::to_vec(&marker)?;
    if let Err(write_error) = write(&target, &bytes) {
        if let Some(kept) = preserved_copy {
            let _ = crate::recovery::remove_if_exists(&kept);
        }
        return Err(write_error);
    }
    Ok(())
}

/// An older DB acknowledgement must not erase a newer recovery snapshot.
pub fn clear_saved(paths: &AppPaths, id: i64, title: &str, content: &Content<'_>) -> AppResult<()> {
    let target = file(paths, id);
    let acknowledged = fingerprint(title, content)?;
    if let Some(checkpoint) = read_path(&target)?.filter(|checkpoint| checkpoint.fingerprint == acknowledged) {
        let previous = read_commit(paths, id)?;
        let next_at = previous
            .filter(|marker| !marker.retired && marker.note_created_at == checkpoint.note_created_at)
            .map_or(checkpoint.draft.at, |marker| marker.at.max(checkpoint.draft.at));
        // Commit the watermark before removal. A browser-process kill can lose a
        // localStorage removal and otherwise resurrect an older cached snapshot.
        let marker = Commit { note_id: id, note_created_at: checkpoint.note_created_at, at: next_at, retired: false };
        crate::recovery::atomic_write(&commit_file(paths, id), &serde_json::to_vec(&marker)?)?;
        crate::recovery::remove_if_exists(&target)?;
    }
    Ok(())
}

pub fn retire_before_purge(paths: &AppPaths, id: i64) -> AppResult<()> {
    let target = file(paths, id);
    // Malformed records are not silently discarded even by an unrelated purge.
    read_path(&target)?;
    read_commit(paths, id)?;
    let retired = Commit { note_id: id, note_created_at: 0, at: crate::db::now_ms(), retired: true };
    crate::recovery::atomic_write(&commit_file(paths, id), &serde_json::to_vec(&retired)?)?;
    Ok(())
}

pub fn discard_purged(paths: &AppPaths, id: i64) -> AppResult<()> {
    let target = file(paths, id);
    read_path(&target)?;
    crate::recovery::remove_if_exists(&target)?;
    SESSIONS.lock().unwrap_or_else(|p| p.into_inner()).remove(&target);
    Ok(())
}

pub fn ensure_readable(paths: &AppPaths, id: i64) -> AppResult<()> {
    read_path(&file(paths, id))?;
    read_commit(paths, id)?;
    Ok(())
}

pub fn purge_note(conn: &r2d2_sqlite::rusqlite::Connection, paths: &AppPaths, id: i64) -> AppResult<()> {
    let note = crate::db::notes::get(conn, id)?.ok_or_else(|| error(crate::i18n::t("err.noteNotFound")))?;
    if note.deleted_at.is_none() { return Err(error(crate::i18n::t("err.noteNotTrashed"))); }
    ensure_readable(paths, id)?;
    retire_before_purge(paths, id)?;
    crate::db::notes::purge(conn, id)?;
    discard_purged(paths, id)
}

pub fn referenced_blobs(paths: &AppPaths) -> AppResult<HashSet<String>> {
    let mut hashes = HashSet::new();
    let entries = match std::fs::read_dir(directory(paths)) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(hashes),
        Err(error) => return Err(error.into()),
    };
    for entry in entries {
        let entry = entry?;
        if entry.path().extension().is_some_and(|extension| extension == "json")
            && let Some(checkpoint) = read_path(&entry.path())? { hashes.extend(checkpoint.draft.blobs); }
    }
    Ok(hashes)
}

/// Read-only preflight check before staging a restore: fails closed if any existing
/// draft or commit watermark is unreadable without mutating or invalidating anything.
pub fn validate_before_restore(paths: &AppPaths) -> AppResult<()> {
    referenced_blobs(paths)?;
    let commits = paths.root.join("draft-commits");
    match std::fs::read_dir(&commits) {
        Ok(entries) => for entry in entries {
            let target = entry?.path();
            if target.extension().is_some_and(|extension| extension == "json") {
                let id = target.file_stem().and_then(|stem| stem.to_str()).and_then(|stem| stem.parse().ok())
                    .ok_or_else(|| error("Invalid native commit filename; original preserved"))?;
                read_commit(paths, id)?;
            }
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {},
        Err(error) => return Err(error.into()),
    }
    Ok(())
}

/// Reversible handle for draft archival during restore staging. If promoting
/// `restore-pending.db` fails, `rollback()` restores archived directories and removes
/// `draft-local-invalidated` only when this archival newly created it.
pub struct RestoreArchive {
    moved: Vec<(PathBuf, PathBuf)>,
    invalidated_path: PathBuf,
    created_invalidated: bool,
}

impl RestoreArchive {
    pub fn rollback(self) -> AppResult<()> {
        let mut errors: Vec<String> = Vec::new();
        if self.created_invalidated
            && let Err(e) = crate::recovery::remove_if_exists(&self.invalidated_path)
        {
            errors.push(format!("remove {}: {e}", self.invalidated_path.display()));
        }
        for (source, archived) in self.moved.into_iter().rev() {
            if let Err(e) = std::fs::rename(&archived, &source) {
                errors.push(format!("restore {} -> {}: {e}", archived.display(), source.display()));
            }
        }
        if !errors.is_empty() {
            return Err(error(format!("Restore archive rollback failed: {}", errors.join("; "))));
        }
        Ok(())
    }
}

/// Archives active drafts and commit watermarks and marks local browser recovery invalidated,
/// rolling back all partial filesystem mutations on any error.
pub fn archive_before_restore_reversible(paths: &AppPaths) -> AppResult<RestoreArchive> {
    validate_before_restore(paths)?;
    let commits = paths.root.join("draft-commits");
    let recovery = paths.root.join("draft-recovery");
    let invalidated_path = paths.root.join("draft-local-invalidated");
    let invalidated_existed = invalidated_path.try_exists()?;
    std::fs::create_dir_all(&recovery)?;

    let mut archive = RestoreArchive {
        moved: Vec::with_capacity(2),
        invalidated_path,
        created_invalidated: false,
    };
    let step: AppResult<()> = (|| {
        for (source, stem) in [(directory(paths), "before-restore-drafts"), (commits, "before-restore-commits")] {
            if source.try_exists()? {
                let dest = crate::recovery::unique_path(&recovery, stem, "dir");
                std::fs::rename(&source, &dest)?;
                archive.moved.push((source, dest));
            }
        }
        // Browser localStorage has no database generation. Its previous cache must
        // never be replayed over a restored database, even when deletion was volatile.
        crate::recovery::atomic_write(&archive.invalidated_path, b"native checkpoint recovery only after restore\n")?;
        archive.created_invalidated = !invalidated_existed;
        Ok(())
    })();
    if let Err(primary) = step {
        if let Err(rollback_error) = archive.rollback() {
            return Err(error(format!("{primary}; {rollback_error}")));
        }
        return Err(primary);
    }
    Ok(archive)
}

/// After every editor has saved, preserve old records outside the active namespace
/// before publishing a restore. A crash can never replay them over the restored DB.
#[cfg(test)]
pub fn archive_before_restore(paths: &AppPaths) -> AppResult<()> {
    archive_before_restore_reversible(paths).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;
    use crate::db::notes::Note;

    fn fixture() -> (tempfile::TempDir, AppPaths, db::Pool, Note) {
        let temp = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(temp.path().join("profile")); paths.ensure().unwrap();
        let pool = db::open(&paths.db).unwrap();
        let note = db::notes::create(&pool.get().unwrap(), &db::notes::NewNote { at: 123, ..Default::default() }).unwrap();
        (temp, paths, pool, note)
    }

    fn draft(text: &str) -> Draft {
        Draft { version: 1, title: "title".into(), doc: serde_json::json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":text}]}]}).to_string(),
            text: text.into(), markdown: text.into(), blobs: vec![], at: 10 }
    }

    #[test]
    fn newer_checkpoint_survives_old_commit_and_late_renderer_requests() {
        let (_temp, paths, pool, note) = fixture();
        open(&paths, &note, "first").unwrap();
        let (old, newest) = (draft("old"), draft("newest"));
        put(&paths, &note, "first".into(), 1, old.clone()).unwrap();
        put(&paths, &note, "first".into(), 2, newest.clone()).unwrap();
        db::notes::save_editor(&mut pool.get().unwrap(), note.id, &old.title, &old.content(), 20).unwrap();
        clear_saved(&paths, note.id, &old.title, &old.content()).unwrap();
        assert_eq!(read_path(&file(&paths, note.id)).unwrap().unwrap().draft.text, "newest");
        assert!(put(&paths, &note, "first".into(), 1, old.clone()).is_err());
        assert!(put(&paths, &note, "first".into(), 2, old.clone()).is_err());
        let recovered = open(&paths, &note, "reopened").unwrap().checkpoint.unwrap();
        assert_eq!(recovered.draft.text, "newest");
        assert!(put(&paths, &note, "first".into(), 3, old).is_err());
        put(&paths, &note, "reopened".into(), 1, newest.clone()).unwrap();
        db::notes::save_editor(&mut pool.get().unwrap(), note.id, &newest.title, &newest.content(), 30).unwrap();
        clear_saved(&paths, note.id, &newest.title, &newest.content()).unwrap();
        assert!(read_path(&file(&paths, note.id)).unwrap().is_none());
        put(&paths, &note, "reopened".into(), 1, newest).unwrap();
        assert!(!file(&paths, note.id).exists(), "duplicate late checkpoint must not recreate an acknowledged file");
    }

    #[test]
    fn malformed_records_block_cleanup_but_are_set_aside_for_their_own_note() {
        let (_temp, paths, _pool, note) = fixture();
        open(&paths, &note, "test").unwrap();
        std::fs::create_dir_all(directory(&paths)).unwrap();
        let target = file(&paths, note.id); std::fs::write(&target, b"truncated").unwrap();
        // Collection and purge stay fail-closed while the record is in place.
        assert!(referenced_blobs(&paths).is_err());
        assert!(archive_before_restore(&paths).is_err());
        assert!(discard_purged(&paths, note.id).is_err());
        assert_eq!(std::fs::read(&target).unwrap(), b"truncated");
        // The note itself still loads and saves; the record is preserved, not deleted (PRD-0.2 A-03).
        assert!(open(&paths, &note, "next").unwrap().checkpoint.is_none());
        assert!(!target.exists());
        let kept: Vec<_> = std::fs::read_dir(paths.root.join("draft-recovery")).unwrap().flatten().collect();
        assert_eq!(kept.len(), 1);
        assert_eq!(std::fs::read(kept[0].path()).unwrap(), b"truncated");
        put(&paths, &note, "next".into(), 1, draft("new")).unwrap();
        assert!(referenced_blobs(&paths).is_ok());
    }

    #[test]
    fn a_save_after_a_failed_checkpoint_sets_the_older_record_aside() {
        let (_temp, paths, _pool, note) = fixture();
        open(&paths, &note, "live").unwrap();
        put(&paths, &note, "live".into(), 1, draft("older")).unwrap();
        assert!(supersede_before_save(&paths, note.id, "other").is_err(), "only the current renderer session");
        assert!(file(&paths, note.id).exists());
        supersede_before_save(&paths, note.id, "live").unwrap();
        assert!(!file(&paths, note.id).exists());
        assert!(open(&paths, &note, "after").unwrap().checkpoint.is_none(), "the older record no longer wins over saved content");
        assert_eq!(std::fs::read_dir(paths.root.join("draft-recovery")).unwrap().count(), 1);
        supersede_before_save(&paths, note.id, "after").unwrap();
    }

    #[test]
    fn concurrent_new_checkpoint_is_not_deleted_by_an_older_save_ack() {
        let (_temp, paths, pool, note) = fixture();
        let (old, newest) = (draft("old in flight"), draft("newest input"));
        {
            let _storage = crate::storage::lock();
            open(&paths, &note, "race").unwrap();
            put(&paths, &note, "race".into(), 1, old.clone()).unwrap();
        }
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        let worker_barrier = barrier.clone();
        let worker_paths = paths.clone(); let id = note.id;
        let worker = std::thread::spawn(move || {
            worker_barrier.wait();
            let _storage = crate::storage::lock();
            db::notes::save_editor(&mut pool.get().unwrap(), id, &old.title, &old.content(), 50).unwrap();
            clear_saved(&worker_paths, id, &old.title, &old.content()).unwrap();
        });
        {
            let _storage = crate::storage::lock();
            put(&paths, &note, "race".into(), 2, newest).unwrap();
            barrier.wait();
        }
        worker.join().unwrap();
        assert_eq!(read_path(&file(&paths, id)).unwrap().unwrap().draft.text, "newest input");
    }

    #[cfg(windows)]
    #[test]
    fn failed_checkpoint_publication_preserves_previous_revision_for_retry() {
        use std::os::windows::fs::OpenOptionsExt;
        let (_temp, paths, _pool, note) = fixture();
        open(&paths, &note, "retry").unwrap();
        put(&paths, &note, "retry".into(), 1, draft("previous")).unwrap();
        let target = file(&paths, note.id);
        let locked = std::fs::OpenOptions::new().read(true).share_mode(1).open(&target).unwrap();
        assert!(put(&paths, &note, "retry".into(), 2, draft("replacement")).is_err());
        drop(locked);
        assert_eq!(read_path(&target).unwrap().unwrap().draft.text, "previous");
        put(&paths, &note, "retry".into(), 2, draft("replacement")).unwrap();
        assert_eq!(read_path(&target).unwrap().unwrap().draft.text, "replacement");
    }

    #[test]
    fn restore_namespace_and_reused_note_identity_cannot_replay_old_drafts() {
        let (_temp, paths, _pool, mut note) = fixture();
        open(&paths, &note, "old").unwrap();
        put(&paths, &note, "old".into(), 1, draft("old database")).unwrap();
        archive_before_restore(&paths).unwrap();
        let restored = open(&paths, &note, "restored").unwrap();
        assert!(restored.checkpoint.is_none());
        assert_eq!(restored.local_after, None);
        put(&paths, &note, "restored".into(), 1, draft("other identity")).unwrap();
        note.created_at += 1;
        assert!(open(&paths, &note, "reused-id").unwrap().checkpoint.is_none());
        assert!(!file(&paths, note.id).exists());
        assert_eq!(std::fs::read_dir(paths.root.join("draft-recovery")).unwrap().count(), 2);
    }

    #[test]
    fn projected_identity_preserves_checkpoint_sessions_watermarks_and_reuse_isolation() {
        let (_temp, paths, pool, note) = fixture();
        let conn = pool.get().unwrap();
        // Match command lookup: hidden is allowed, and no editor body needs decoding.
        db::notes::set_visible(&conn, note.id, false).unwrap();
        conn.execute("UPDATE notes SET doc = zeroblob(1024) WHERE id = ?1", [note.id]).unwrap();
        assert!(db::notes::get(&conn, note.id).is_err());
        let identity = db::notes::active_identity(&conn, note.id).unwrap().unwrap();
        open(&paths, identity, "first").unwrap();
        let old = draft("old");
        let newest = draft("newest");
        put(&paths, identity, "first".into(), 1, old.clone()).unwrap();
        put(&paths, identity, "first".into(), 2, newest.clone()).unwrap();
        clear_saved(&paths, note.id, &old.title, &old.content()).unwrap();
        let reopened = open(&paths, identity, "next").unwrap();
        assert_eq!(reopened.checkpoint.unwrap().draft.text, "newest");
        assert!(put(&paths, identity, "first".into(), 3, old).is_err());
        put(&paths, identity, "next".into(), 1, newest.clone()).unwrap();
        clear_saved(&paths, note.id, &newest.title, &newest.content()).unwrap();
        assert_eq!(open(&paths, identity, "next").unwrap().local_after, Some(newest.at));
        put(&paths, identity, "next".into(), 1, newest.clone()).unwrap();
        assert!(!file(&paths, note.id).exists(), "acknowledged duplicate must not recreate a checkpoint");
        put(&paths, identity, "next".into(), 2, newest).unwrap();
        let original = std::fs::read(file(&paths, note.id)).unwrap();

        conn.execute("UPDATE notes SET created_at = created_at + 1 WHERE id = ?1", [note.id]).unwrap();
        let replacement = db::notes::active_identity(&conn, note.id).unwrap().unwrap();
        assert_ne!(replacement, identity);
        let recovered = open(&paths, replacement, "replacement").unwrap();
        assert!(recovered.checkpoint.is_none());
        assert_eq!(recovered.local_after, None);
        assert!(!file(&paths, note.id).exists());
        let archived = std::fs::read_dir(paths.root.join("draft-recovery")).unwrap()
            .map(|entry| std::fs::read(entry.unwrap().path()).unwrap()).collect::<Vec<_>>();
        assert_eq!(archived, vec![original]);
        assert!(put(&paths, replacement, "next".into(), 3, draft("late old session")).is_err());
        put(&paths, replacement, "replacement".into(), 1, draft("replacement input")).unwrap();
        assert_eq!(read_path(&file(&paths, note.id)).unwrap().unwrap().note_created_at, replacement.created_at);
    }

    #[test]
    fn committed_watermark_and_purge_tombstone_prevent_stale_browser_recovery() {
        let (_temp, paths, _pool, note) = fixture();
        assert_eq!(open(&paths, &note, "legacy").unwrap().local_after, Some(0));
        let mut saved = draft("committed input"); saved.at = 456;
        put(&paths, &note, "legacy".into(), 1, saved.clone()).unwrap();
        clear_saved(&paths, note.id, &saved.title, &saved.content()).unwrap();
        let reopened = open(&paths, &note, "next").unwrap();
        assert!(reopened.checkpoint.is_none());
        assert_eq!(reopened.local_after, Some(456));
        put(&paths, &note, "next".into(), 1, draft("checkpoint before purge")).unwrap();
        retire_before_purge(&paths, note.id).unwrap();
        // A process can die after the SQL delete but before journal removal. Even
        // the same ID and creation millisecond must not revive that native/local data.
        let reused = open(&paths, &note, "reused").unwrap();
        assert_eq!(reused.local_after, None);
        assert!(reused.checkpoint.is_none());
        assert!(!file(&paths, note.id).exists());
        assert_eq!(std::fs::read_dir(paths.root.join("draft-recovery")).unwrap().count(), 1);
        let corrupt = commit_file(&paths, note.id);
        std::fs::write(&corrupt, b"broken watermark").unwrap();
        let reopened = open(&paths, &note, "corrupt").unwrap();
        assert_eq!(reopened.local_after, None, "without a readable watermark browser drafts are ignored");
        assert!(!corrupt.exists());
        assert_eq!(std::fs::read_dir(paths.root.join("draft-recovery")).unwrap().count(), 2);
    }

    #[test]
    fn purge_validates_state_and_preserves_active_journal_when_sql_delete_fails() {
        let (_temp, paths, pool, note) = fixture();
        let conn = pool.get().unwrap();
        open(&paths, &note, "purge").unwrap();
        put(&paths, &note, "purge".into(), 1, draft("recovery content")).unwrap();
        let target = file(&paths, note.id); let before = std::fs::read(&target).unwrap();
        assert!(purge_note(&conn, &paths, note.id).is_err());
        assert!(purge_note(&conn, &paths, note.id + 1).is_err());
        assert!(!commit_file(&paths, note.id).exists());
        assert_eq!(std::fs::read(&target).unwrap(), before);
        db::notes::trash(&conn, note.id, 5).unwrap();
        conn.execute_batch("CREATE TRIGGER fail_purge BEFORE DELETE ON notes BEGIN SELECT RAISE(FAIL, 'injected delete failure'); END;").unwrap();
        assert!(purge_note(&conn, &paths, note.id).is_err());
        assert!(db::notes::get(&conn, note.id).unwrap().is_some());
        assert_eq!(std::fs::read(&target).unwrap(), before);
        assert!(read_commit(&paths, note.id).unwrap().unwrap().retired);
        conn.execute_batch("DROP TRIGGER fail_purge").unwrap();
        purge_note(&conn, &paths, note.id).unwrap();
        assert!(db::notes::get(&conn, note.id).unwrap().is_none());
        assert!(!target.exists());
    }

    #[cfg(windows)]
    #[test]
    fn purge_retirement_write_failure_keeps_database_and_recovery_record() {
        use std::os::windows::fs::OpenOptionsExt;
        let (_temp, paths, pool, note) = fixture();
        let conn = pool.get().unwrap();
        open(&paths, &note, "purge-io").unwrap();
        let first = draft("first");
        put(&paths, &note, "purge-io".into(), 1, first.clone()).unwrap();
        clear_saved(&paths, note.id, &first.title, &first.content()).unwrap();
        put(&paths, &note, "purge-io".into(), 2, draft("unsaved recovery")).unwrap();
        db::notes::trash(&conn, note.id, 5).unwrap();
        let target = file(&paths, note.id); let before = std::fs::read(&target).unwrap();
        let marker = commit_file(&paths, note.id); let marker_before = std::fs::read(&marker).unwrap();
        let locked = std::fs::OpenOptions::new().read(true).share_mode(1).open(&marker).unwrap();
        assert!(purge_note(&conn, &paths, note.id).is_err());
        drop(locked);
        assert!(db::notes::get(&conn, note.id).unwrap().is_some());
        assert_eq!(std::fs::read(target).unwrap(), before);
        assert_eq!(std::fs::read(&marker).unwrap(), marker_before);
        std::fs::write(&marker, b"malformed commit").unwrap();
        assert!(purge_note(&conn, &paths, note.id).is_err());
        assert!(db::notes::get(&conn, note.id).unwrap().is_some());
    }

    #[test]
    fn failed_corrupt_watermark_replacement_preserves_fail_closed_local_after() {
        let (_temp, paths, _pool, note) = fixture();
        let commits_dir = paths.root.join("draft-commits");
        std::fs::create_dir_all(&commits_dir).unwrap();
        let marker = commit_file(&paths, note.id);
        std::fs::write(&marker, b"{corrupt-watermark").unwrap();

        // Simulate atomic_write failure after preserving the corrupt watermark file.
        let err = record_commit_watermark_with(&paths, &note, 300, |_path, _bytes| {
            Err(error("injected disk full during watermark replacement"))
        });
        assert!(err.is_err());
        assert_eq!(std::fs::read(&marker).unwrap(), b"{corrupt-watermark", "corrupt watermark must remain in place on failed replacement");
        let recovery_count = std::fs::read_dir(paths.root.join("draft-recovery")).unwrap().count();
        assert_eq!(recovery_count, 0, "failed replacement must clean up duplicate preserved copy");

        // Opening the note must still treat the watermark as lost (None), never fail-open Some(0).
        let reopened = open(&paths, &note, "after-failed-replace").unwrap();
        assert_eq!(reopened.local_after, None);
        assert_eq!(std::fs::read_dir(paths.root.join("draft-recovery")).unwrap().count(), 1);

        // On successful replacement of a corrupt watermark, original bytes are preserved and watermark updates.
        std::fs::write(&marker, b"{corrupt-watermark-2").unwrap();
        record_commit_watermark(&paths, &note, 400).unwrap();
        assert_eq!(open(&paths, &note, "after-success").unwrap().local_after, Some(400));
        let preserved: Vec<Vec<u8>> = std::fs::read_dir(paths.root.join("draft-recovery")).unwrap()
            .map(|e| std::fs::read(e.unwrap().path()).unwrap()).collect();
        assert!(preserved.iter().any(|b| b == b"{corrupt-watermark-2"));
    }
}
