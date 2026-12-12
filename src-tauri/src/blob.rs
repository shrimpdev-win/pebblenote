use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use image::RgbaImage;

use crate::error::{AppError, AppResult};
use crate::imaging;
use crate::paths::AppPaths;

pub const THUMB_PX: u32 = 256;
pub const PREVIEW_PX: u32 = 1024;
pub const MAX_UPLOAD_LEASES: usize = 4096;
/// A lease only bridges `blob_put` and the first checkpoint/save that references the image,
/// which takes seconds. After a day it is stale and stops counting against the limit, so a
/// long session can never run out of upload slots (PRD-0.2 A-05).
const UPLOAD_LEASE_TTL_MS: i64 = 24 * 60 * 60 * 1000;

/// Version 1 stored bare hashes; version 2 adds the lease time. Both are read.
#[derive(serde::Serialize, serde::Deserialize)]
struct UploadLeases {
    version: u8,
    #[serde(default)]
    hashes: Vec<String>,
    #[serde(default)]
    leases: Vec<UploadLease>,
}

#[derive(serde::Serialize, serde::Deserialize, Clone)]
struct UploadLease {
    hash: String,
    at: i64,
}

/// Content-addressed image store: blobs/ (PNG fallbacks and GIF originals), thumbs/ and previews/ (WebP).
#[derive(Clone)]
pub struct BlobStore {
    blobs: PathBuf,
    thumbs: PathBuf,
    previews: PathBuf,
    upload_leases: PathBuf,
}

/// Only 64-char lowercase hex is accepted, which also rules out path traversal.
pub fn is_valid_hash(hash: &str) -> bool {
    hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn sharded(dir: &Path, hash: &str, ext: &str) -> PathBuf {
    // Paths read from a damaged database must not panic or escape the store.
    if !is_valid_hash(hash) { return dir.join("_invalid").join(format!("invalid.{ext}")); }
    dir.join(&hash[..2]).join(format!("{hash}.{ext}"))
}

fn write_atomic(path: &Path, bytes: &[u8]) -> AppResult<()> {
    crate::recovery::atomic_write(path, bytes)
}

fn touch(path: &Path) -> AppResult<()> {
    std::fs::OpenOptions::new().write(true).open(path)?.set_modified(SystemTime::now())?;
    Ok(())
}

/// Cleanup never follows links or Windows reparse points outside the image store.
/// This is a guard against existing links, not concurrent ancestor replacement.
fn local_metadata(path: &Path) -> Option<std::fs::Metadata> {
    let metadata = std::fs::symlink_metadata(path).ok()?;
    if metadata.file_type().is_symlink() { return None; }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 { return None; }
    }
    Some(metadata)
}

impl BlobStore {
    pub fn new(paths: &AppPaths) -> Self {
        Self {
            blobs: paths.blobs.clone(), thumbs: paths.thumbs.clone(), previews: paths.previews.clone(),
            upload_leases: paths.root.join("pending-uploads.json"),
        }
    }

    pub fn original(&self, hash: &str) -> PathBuf {
        sharded(&self.blobs, hash, "png")
    }

    pub fn gif(&self, hash: &str) -> PathBuf {
        sharded(&self.blobs, hash, "gif")
    }

    pub fn thumb(&self, hash: &str) -> PathBuf {
        sharded(&self.thumbs, hash, "webp")
    }

    pub fn preview(&self, hash: &str) -> PathBuf {
        sharded(&self.previews, hash, "webp")
    }

    pub fn put_original(&self, hash: &str, png: &[u8]) -> AppResult<()> {
        if !is_valid_hash(hash) { return Err(AppError::Other("Invalid image hash".into())); }
        if png.len() > imaging::MAX_IMAGE_BYTES { return Err(AppError::Other("Normalized image exceeds 50 MiB".into())); }
        let path = self.original(hash);
        if !path.exists() {
            write_atomic(&path, png)?;
        } else {
            // Reusing old content is a new use, including the interval before its DB commit.
            touch(&path)?;
        }
        Ok(())
    }

    pub fn put_gif(&self, hash: &str, gif: &[u8]) -> AppResult<()> {
        if !is_valid_hash(hash) { return Err(AppError::Other("Invalid image hash".into())); }
        if !imaging::is_gif(gif) || gif.len() > imaging::MAX_IMAGE_BYTES {
            return Err(AppError::Other("Invalid GIF or image input exceeds 50 MiB".into()));
        }
        let path = self.gif(hash);
        if !path.exists() {
            write_atomic(&path, gif)?;
        } else {
            touch(&path)?;
        }
        Ok(())
    }

    /// Writes the list thumbnail and the large preview if they do not exist yet.
    /// Generates the 1024px preview first, then downscales the preview to the 256px thumbnail
    /// instead of filtering the full-resolution image twice.
    pub fn put_derivatives(&self, hash: &str, img: &RgbaImage) -> AppResult<()> {
        if !is_valid_hash(hash) { return Err(AppError::Other("Invalid image hash".into())); }
        let preview_path = self.preview(hash);
        let thumb_path = self.thumb(hash);
        if preview_path.exists() && thumb_path.exists() {
            touch(&preview_path)?;
            touch(&thumb_path)?;
            return Ok(());
        }
        let preview_img = imaging::fit(img, PREVIEW_PX);
        if !preview_path.exists() {
            write_atomic(&preview_path, &imaging::encode_webp(&preview_img)?)?;
        } else {
            touch(&preview_path)?;
        }
        if !thumb_path.exists() {
            let thumb_img = imaging::fit(&preview_img, THUMB_PX);
            write_atomic(&thumb_path, &imaging::encode_webp(&thumb_img)?)?;
        } else {
            touch(&thumb_path)?;
        }
        Ok(())
    }

    /// `blob_put` precedes the note-content IPC. Persist leases across crashes so startup
    /// GC cannot delete an image referenced only by a recoverable editor draft. Leases
    /// are not released by hash: another editor may still be waiting to save that image.
    /// Call while holding `storage::lock`, just before returning the uploaded reference.
    pub fn lease_upload(&self, hash: &str) -> AppResult<()> {
        self.lease_upload_at(hash, crate::db::now_ms())
    }

    fn lease_upload_at(&self, hash: &str, now: i64) -> AppResult<()> {
        if !is_valid_hash(hash) { return Err(AppError::Other("Invalid image hash".into())); }
        let mut leases = self.live_upload_leases(now)?;
        leases.retain(|lease| lease.hash != hash);
        if leases.len() >= MAX_UPLOAD_LEASES {
            return Err(AppError::Other("Too many pending image uploads in this session. Save your notes and restart PebbleNote before adding more images.".into()));
        }
        leases.push(UploadLease { hash: hash.to_string(), at: now });
        leases.sort_by(|a, b| a.hash.cmp(&b.hash));
        crate::recovery::atomic_write(&self.upload_leases, &serde_json::to_vec(&UploadLeases { version: 2, hashes: Vec::new(), leases })?)
    }

    fn upload_leases(&self) -> AppResult<HashSet<String>> {
        Ok(self.live_upload_leases(crate::db::now_ms())?.into_iter().map(|lease| lease.hash).collect())
    }

    /// Unexpired leases. Version 1 entries have no time and get a fresh lease on read, so
    /// upgrading never shortens the protection an existing journal had.
    fn live_upload_leases(&self, now: i64) -> AppResult<Vec<UploadLease>> {
        let file = match std::fs::File::open(&self.upload_leases) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(error.into()),
        };
        // Bounds both parsing work and accidental/malicious journal growth.
        if file.metadata()?.len() > (MAX_UPLOAD_LEASES * 100 + 256) as u64 {
            return Err(AppError::Other("Pending image upload journal exceeds its limit; image cleanup was skipped".into()));
        }
        let journal: UploadLeases = serde_json::from_reader(file)?;
        let leases: Vec<UploadLease> = match journal.version {
            1 => journal.hashes.into_iter().map(|hash| UploadLease { hash, at: now }).collect(),
            2 => journal.leases,
            _ => return Err(AppError::Other("Invalid pending image upload journal; image cleanup was skipped".into())),
        };
        if leases.len() > MAX_UPLOAD_LEASES || leases.iter().any(|lease| !is_valid_hash(&lease.hash)) {
            return Err(AppError::Other("Invalid pending image upload journal; image cleanup was skipped".into()));
        }
        Ok(leases.into_iter().filter(|lease| now.saturating_sub(lease.at) < UPLOAD_LEASE_TTL_MS).collect())
    }

    /// Only after a successful global save barrier, while holding `storage::lock`.
    /// Never clear on a single note save/hide because other windows may have pending drafts.
    pub fn clear_upload_leases(&self) -> AppResult<()> {
        crate::recovery::remove_if_exists(&self.upload_leases)
    }

    /// Deletes stored files whose hash is not in `referenced`. Files younger than `min_age`
    /// are kept as a secondary safeguard. The caller must hold `storage::lock` from
    /// reference collection until this function returns. Upload leases are also retained.
    pub fn gc(&self, referenced: &HashSet<String>, min_age: Duration) -> AppResult<usize> {
        let cutoff = SystemTime::now() - min_age;
        let leased = self.upload_leases()?;
        let mut removed = 0;
        for dir in [&self.blobs, &self.thumbs, &self.previews] {
            if !local_metadata(dir).is_some_and(|m| m.is_dir()) { continue; }
            let Ok(shards) = std::fs::read_dir(dir) else { continue };
            for shard in shards.flatten() {
                if !local_metadata(&shard.path()).is_some_and(|m| m.is_dir()) { continue; }
                let Ok(files) = std::fs::read_dir(shard.path()) else { continue };
                for file in files.flatten() {
                    let path = file.path();
                    let Some(metadata) = local_metadata(&path).filter(|m| m.is_file()) else { continue; };
                    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or_default();
                    let orphan = !referenced.contains(stem) && !leased.contains(stem);
                    let stale_tmp = path.extension().is_some_and(|e| e == "tmp");
                    let old = metadata.modified().is_ok_and(|t| t <= cutoff);
                    if (orphan || stale_tmp) && old && std::fs::remove_file(&path).is_ok() {
                        removed += 1;
                    }
                }
            }
        }
        Ok(removed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const H1: &str = "1111111111111111111111111111111111111111111111111111111111111111";
    const H2: &str = "2222222222222222222222222222222222222222222222222222222222222222";

    #[test]
    fn validates_hash() {
        assert!(is_valid_hash(H1));
        assert!(!is_valid_hash("../../etc/passwd"));
        assert!(!is_valid_hash(&H1.to_uppercase().replace('1', "A")));
        assert!(!is_valid_hash(&H1[..63]));
    }

    #[test]
    fn stores_and_collects_orphans() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().to_path_buf());
        paths.ensure().unwrap();
        let store = BlobStore::new(&paths);
        let img = RgbaImage::new(600, 300);

        for h in [H1, H2] {
            store.put_original(h, b"png").unwrap();
            store.put_derivatives(h, &img).unwrap();
        }
        assert!(store.thumb(H1).exists() && store.preview(H2).exists());
        let thumb = image::open(store.thumb(H1)).unwrap();
        assert_eq!((thumb.width(), thumb.height()), (256, 128));

        let keep: HashSet<String> = [H1.to_string()].into();
        assert_eq!(store.gc(&keep, Duration::from_secs(3600)).unwrap(), 0);
        assert_eq!(store.gc(&keep, Duration::ZERO).unwrap(), 3);
        assert!(store.original(H1).exists());
        assert!(!store.original(H2).exists() && !store.thumb(H2).exists() && !store.preview(H2).exists());
    }

    #[cfg(windows)]
    #[test]
    fn cleanup_does_not_follow_junctions_at_the_store_or_shard() {
        use std::os::windows::process::CommandExt;
        fn junction(link: &Path, target: &Path) {
            let result = std::process::Command::new("cmd.exe")
                .args(["/D", "/C", "mklink", "/J"])
                .arg(link).arg(target)
                .creation_flags(0x08000000) // CREATE_NO_WINDOW
                .output().unwrap();
            assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
        }

        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().join("profile"));
        paths.ensure().unwrap();
        let store = BlobStore::new(&paths);
        let outside = dir.path().join("unrelated");
        std::fs::create_dir_all(outside.join("aa")).unwrap();
        let sentinel = outside.join("aa").join(format!("{H2}.png"));
        std::fs::write(&sentinel, b"keep unrelated image").unwrap();
        let shard_link = paths.blobs.join("aa");
        junction(&shard_link, &outside.join("aa"));
        store.put_original(H1, b"ordinary orphan").unwrap();
        assert_eq!(store.gc(&HashSet::new(), Duration::ZERO).unwrap(), 1);
        assert_eq!(std::fs::read(&sentinel).unwrap(), b"keep unrelated image");
        std::fs::remove_dir(&shard_link).unwrap();

        // The whole originals directory may itself be a junction.
        std::fs::remove_dir(paths.blobs.join("11")).unwrap();
        std::fs::remove_dir(&paths.blobs).unwrap();
        junction(&paths.blobs, &outside);
        assert_eq!(store.gc(&HashSet::new(), Duration::ZERO).unwrap(), 0);
        assert_eq!(std::fs::read(&sentinel).unwrap(), b"keep unrelated image");
        std::fs::remove_dir(&paths.blobs).unwrap();
    }

    #[test]
    fn reusing_old_content_refreshes_the_grace_period() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().to_path_buf());
        paths.ensure().unwrap();
        let store = BlobStore::new(&paths);
        store.put_original(H1, b"png").unwrap();
        std::fs::OpenOptions::new().write(true).open(store.original(H1)).unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(3600)).unwrap();
        store.put_original(H1, b"png").unwrap();
        assert_eq!(store.gc(&HashSet::new(), Duration::from_secs(600)).unwrap(), 0);
        assert!(store.original(H1).exists());
    }

    #[test]
    fn concurrent_identical_writes_have_independent_temporary_files() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().to_path_buf());
        paths.ensure().unwrap();
        let store = BlobStore::new(&paths);
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(8));
        let workers: Vec<_> = (0..8).map(|_| {
            let store = store.clone();
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                barrier.wait();
                store.put_original(H1, b"identical png").unwrap();
            })
        }).collect();
        for worker in workers { worker.join().unwrap(); }
        assert_eq!(std::fs::read(store.original(H1)).unwrap(), b"identical png");
        let shard = store.original(H1).parent().unwrap().to_path_buf();
        assert_eq!(std::fs::read_dir(shard).unwrap().count(), 1);
    }

    #[test]
    fn upload_leases_are_bounded_and_profile_scoped() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().join("first"));
        paths.ensure().unwrap();
        let store = BlobStore::new(&paths);
        store.put_original(H1, b"png").unwrap();
        store.lease_upload(H1).unwrap();
        assert_eq!(store.gc(&HashSet::new(), Duration::ZERO).unwrap(), 0);
        let hashes = std::iter::once(H1.to_string()).chain((0..MAX_UPLOAD_LEASES - 1).map(|i| format!("{i:064x}"))).collect();
        crate::recovery::atomic_write(&store.upload_leases, &serde_json::to_vec(&UploadLeases { version: 1, hashes, leases: Vec::new() }).unwrap()).unwrap();
        assert!(store.lease_upload(H2).is_err());
        assert!(store.lease_upload(H1).is_ok(), "renewing an existing lease needs no extra slot");
        let other_paths = AppPaths::at(dir.path().join("second"));
        other_paths.ensure().unwrap();
        let other = BlobStore::new(&other_paths);
        other.put_original(H1, b"png").unwrap();
        assert_eq!(other.gc(&HashSet::new(), Duration::ZERO).unwrap(), 1);
    }

    #[test]
    fn stale_upload_leases_expire_and_free_their_slots() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().to_path_buf());
        paths.ensure().unwrap();
        let store = BlobStore::new(&paths);
        store.put_original(H1, b"png").unwrap();
        let start = 1_000_000_000_000;
        store.lease_upload_at(H1, start).unwrap();
        let leases = std::iter::once(UploadLease { hash: H1.to_string(), at: start })
            .chain((1..MAX_UPLOAD_LEASES).map(|i| UploadLease { hash: format!("{i:064x}"), at: start }))
            .collect();
        crate::recovery::atomic_write(&store.upload_leases, &serde_json::to_vec(&UploadLeases { version: 2, hashes: Vec::new(), leases }).unwrap()).unwrap();
        assert!(store.lease_upload_at(H2, start + 1).is_err(), "full while every lease is live");
        assert!(store.live_upload_leases(start + 1).unwrap().iter().any(|lease| lease.hash == H1), "live leases protect images");
        let later = start + UPLOAD_LEASE_TTL_MS + 1;
        store.lease_upload_at(H2, later).unwrap();
        let live = store.live_upload_leases(later).unwrap();
        assert_eq!(live.len(), 1, "expired leases were dropped when the journal was rewritten");
        assert_eq!(live[0].hash, H2);
    }

    #[test]
    fn upload_journal_survives_restart_and_corruption_prevents_collection() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().to_path_buf());
        paths.ensure().unwrap();
        {
            let store = BlobStore::new(&paths);
            store.put_original(H1, b"png").unwrap();
            store.lease_upload(H1).unwrap();
        }
        let reopened = BlobStore::new(&paths);
        assert_eq!(reopened.gc(&HashSet::new(), Duration::ZERO).unwrap(), 0);
        std::fs::write(paths.root.join("pending-uploads.json"), b"truncated journal").unwrap();
        assert!(reopened.gc(&HashSet::new(), Duration::ZERO).is_err());
        assert!(reopened.original(H1).exists());
        reopened.clear_upload_leases().unwrap();
        assert_eq!(reopened.gc(&HashSet::new(), Duration::ZERO).unwrap(), 1);
    }

    #[test]
    fn invalid_hashes_neither_escape_the_store_nor_panic() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().to_path_buf());
        let store = BlobStore::new(&paths);
        for hash in ["", "a", "../../outside"] {
            assert!(store.original(hash).starts_with(&paths.blobs));
            assert!(store.put_original(hash, b"png").is_err());
            assert!(store.put_gif(hash, b"GIF89a").is_err());
            assert!(store.lease_upload(hash).is_err());
        }
    }

    #[test]
    fn stores_and_collects_gifs_alongside_originals() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().to_path_buf());
        paths.ensure().unwrap();
        let store = BlobStore::new(&paths);
        store.put_original(H1, b"png").unwrap();
        store.put_gif(H1, b"GIF89a...").unwrap();
        assert!(store.gif(H1).exists());
        let keep: HashSet<String> = [H1.to_string()].into();
        assert_eq!(store.gc(&keep, Duration::ZERO).unwrap(), 0);
        assert!(store.gif(H1).exists());
        assert_eq!(store.gc(&HashSet::new(), Duration::ZERO).unwrap(), 2);
        assert!(!store.gif(H1).exists() && !store.original(H1).exists());
    }
}
