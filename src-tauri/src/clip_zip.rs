//! Download selected clipboard payloads as ordinary files in one atomic ZIP.
use std::{
    collections::HashSet,
    fs::File,
    io::{Read, Write},
    path::{Path, PathBuf},
};

use r2d2_sqlite::rusqlite::Connection;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;
use zip::{ZipWriter, write::SimpleFileOptions};

use crate::{
    blob::{self, BlobStore},
    db::clips,
    error::{AppError, AppResult},
    i18n::{t, tf},
    state::AppState,
};

const MAX_ENTRIES: usize = 100_000;

enum Payload {
    Text(String),
    Image(File, PathBuf, &'static str),
    Paths(Vec<PathBuf>),
}

struct SelectedClip {
    id: i64,
    payload: Payload,
}

fn source_error(path: &Path, error: impl std::fmt::Display) -> AppError {
    AppError::Other(tf(
        "err.clipZipSource",
        &[("path", &path.display()), ("e", &error)],
    ))
}

/// Open image handles while the storage lock protects them from retention/restore.
/// The lock and DB connection are released before folder traversal or compression.
fn snapshot(conn: &Connection, store: &BlobStore, ids: Vec<i64>) -> AppResult<Vec<SelectedClip>> {
    if ids.is_empty() || ids.len() > MAX_ENTRIES || ids.iter().any(|id| *id <= 0) {
        return Err(AppError::Other(t("err.clipZipSelection")));
    }
    let transaction = conn.unchecked_transaction()?;
    let mut seen = HashSet::new();
    let mut selected = Vec::new();
    for id in ids.into_iter().filter(|id| seen.insert(*id)) {
        let content = clips::content(&transaction, id)?
            .ok_or_else(|| AppError::Other(t("err.clipNotFound")))?;
        let payload = match content.kind.as_str() {
            "image" => {
                let hash = content
                    .blob_hash
                    .as_deref()
                    .filter(|hash| blob::is_valid_hash(hash))
                    .ok_or_else(|| AppError::Other(t("err.noImageData")))?;
                let gif = store.gif(hash);
                let (file, path, extension) = match File::open(&gif) {
                    Ok(file) => (file, gif, "gif"),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        let png = store.original(hash);
                        (
                            File::open(&png).map_err(|error| source_error(&png, error))?,
                            png,
                            "png",
                        )
                    }
                    Err(error) => return Err(source_error(&gif, error)),
                };
                if !file.metadata()?.is_file() {
                    return Err(AppError::Other(t("err.noImageData")));
                }
                Payload::Image(file, path, extension)
            }
            "files" => {
                let paths: Vec<_> = content
                    .text
                    .unwrap_or_default()
                    .lines()
                    .filter(|line| !line.is_empty())
                    .map(PathBuf::from)
                    .collect();
                if paths.is_empty() {
                    return Err(AppError::Other(t("err.clipZipSelection")));
                }
                Payload::Paths(paths)
            }
            "text" | "link" | "email" | "color" | "code" => {
                Payload::Text(content.text.unwrap_or_default())
            }
            _ => return Err(AppError::Other(t("err.clipZipSelection"))),
        };
        selected.push(SelectedClip { id, payload });
    }
    transaction.commit()?;
    Ok(selected)
}

enum Source {
    Bytes(Vec<u8>),
    OpenFile(File),
    Path(PathBuf),
    Directory,
}

struct Entry {
    name: String,
    source: Source,
}

fn safe_name(path: &Path) -> String {
    let raw = path.file_name().unwrap_or_default().to_string_lossy();
    let name: String = raw
        .chars()
        .map(|c| {
            if c.is_control() || "<>:\"/\\|?*".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    let name = name.trim_end_matches(['.', ' ']);
    if name.is_empty() {
        return "file".into();
    }
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.as_bytes()[3].is_ascii_digit())
    {
        format!("_{name}")
    } else {
        name.into()
    }
}

fn regular_metadata(path: &Path) -> AppResult<std::fs::Metadata> {
    let metadata = std::fs::symlink_metadata(path).map_err(|error| source_error(path, error))?;
    let mut linked = metadata.file_type().is_symlink();
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        linked |= metadata.file_attributes() & 0x400 != 0;
    }
    if linked || !(metadata.is_dir() || metadata.is_file()) {
        return Err(source_error(path, t("err.clipZipRegular")));
    }
    Ok(metadata)
}

fn add_tree(
    entries: &mut Vec<Entry>,
    path: PathBuf,
    name: String,
    depth: usize,
    target: Option<&Path>,
) -> AppResult<()> {
    if entries.len() >= MAX_ENTRIES || depth > 128 {
        return Err(AppError::Other(t("err.clipZipLimit")));
    }
    let metadata = regular_metadata(&path)?;
    if target
        .is_some_and(|target| std::fs::canonicalize(&path).is_ok_and(|source| source == target))
    {
        return Err(AppError::Other(t("err.clipZipTarget")));
    }
    if metadata.is_dir() {
        entries.push(Entry {
            name: format!("{name}/"),
            source: Source::Directory,
        });
        let mut children = std::fs::read_dir(&path)
            .map_err(|error| source_error(&path, error))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| source_error(&path, error))?;
        children.sort_by_key(|child| child.file_name());
        for child in children {
            let path = child.path();
            add_tree(
                entries,
                path.clone(),
                format!("{name}/{}", safe_name(&path)),
                depth + 1,
                target,
            )?;
        }
    } else {
        entries.push(Entry {
            name,
            source: Source::Path(path),
        });
    }
    Ok(())
}

fn zip_error(error: zip::result::ZipError) -> AppError {
    AppError::Other(format!("ZIP: {error}"))
}

fn write_archive(selected: Vec<SelectedClip>, target: &Path) -> AppResult<()> {
    // Enumerate before creating the temp file, even when saving inside a selected folder.
    let canonical_target = std::fs::canonicalize(target).ok();
    let mut entries = Vec::new();
    for (index, clip) in selected.into_iter().enumerate() {
        let prefix = format!("{:03}-clip-{}", index + 1, clip.id);
        match clip.payload {
            Payload::Text(text) => entries.push(Entry {
                name: format!("{prefix}.txt"),
                source: Source::Bytes(text.into_bytes()),
            }),
            Payload::Image(file, path, extension) => {
                if canonical_target.as_ref().is_some_and(|target| {
                    std::fs::canonicalize(path).is_ok_and(|source| &source == target)
                }) {
                    return Err(AppError::Other(t("err.clipZipTarget")));
                }
                entries.push(Entry {
                    name: format!("{prefix}.{extension}"),
                    source: Source::OpenFile(file),
                });
            }
            Payload::Paths(paths) => {
                for (index, path) in paths.into_iter().enumerate() {
                    let name = format!("{prefix}/{:03}-{}", index + 1, safe_name(&path));
                    add_tree(&mut entries, path, name, 0, canonical_target.as_deref())?;
                }
            }
        }
        if entries.len() > MAX_ENTRIES {
            return Err(AppError::Other(t("err.clipZipLimit")));
        }
    }
    let mut names = HashSet::new();
    if entries.is_empty()
        || entries
            .iter()
            .any(|entry| !names.insert(entry.name.to_lowercase()))
    {
        return Err(AppError::Other(t("err.clipZipSelection")));
    }
    let parent = target
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
    let mut zip = ZipWriter::new(temporary.as_file_mut());
    let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    for entry in entries {
        match entry.source {
            Source::Directory => zip.add_directory(entry.name, options).map_err(zip_error)?,
            Source::Bytes(bytes) => {
                zip.start_file(entry.name, options).map_err(zip_error)?;
                zip.write_all(&bytes)?;
            }
            source => {
                let mut file = match source {
                    Source::OpenFile(file) => file,
                    Source::Path(path) => {
                        regular_metadata(&path)?;
                        File::open(&path).map_err(|error| source_error(&path, error))?
                    }
                    _ => unreachable!(),
                };
                let length = file.metadata()?.len();
                zip.start_file(
                    entry.name,
                    options.large_file(length >= u64::from(u32::MAX)),
                )
                .map_err(zip_error)?;
                // Bound reads if another program keeps appending to a selected file.
                let copied =
                    std::io::copy(&mut (&mut file).take(length.saturating_add(1)), &mut zip)?;
                if copied != length {
                    return Err(AppError::Other(t("err.clipZipChanged")));
                }
            }
        }
    }
    zip.finish().map_err(zip_error)?;
    temporary.as_file().sync_all()?;
    // A failed write/CRC check leaves an existing destination untouched.
    {
        let mut verify = zip::ZipArchive::new(File::open(temporary.path())?).map_err(zip_error)?;
        for index in 0..verify.len() {
            std::io::copy(
                &mut verify.by_index(index).map_err(zip_error)?,
                &mut std::io::sink(),
            )?;
        }
    }
    temporary.persist(target).map_err(|error| error.error)?;
    Ok(())
}

#[tauri::command(async)]
pub fn clips_save_zip(
    app: AppHandle,
    state: State<'_, AppState>,
    ids: Vec<i64>,
) -> AppResult<Option<String>> {
    let mut dialog = app
        .dialog()
        .file()
        .set_title(t("dlg.clipZip"))
        .set_file_name(format!(
            "PebbleNote-clips-{}.zip",
            crate::backup::local_stamp(false)
        ))
        .add_filter(t("dlg.zipFilter"), &["zip"]);
    if let Some(window) = app.get_webview_window(crate::flyout::LABEL) {
        dialog = dialog.set_parent(&window);
    }
    let Some(picked) = dialog.blocking_save_file() else {
        return Ok(None);
    };
    let target = picked
        .into_path()
        .map_err(|error| AppError::Other(error.to_string()))?;
    let selected = {
        let _storage = crate::storage::lock();
        crate::lifecycle::ensure_available()?;
        snapshot(&*state.pool.get()?, &BlobStore::new(&state.paths), ids)?
    };
    write_archive(selected, &target)?;
    Ok(Some(target.display().to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{clipboard::classify::Kind, db::migrations, paths::AppPaths};

    fn setup() -> (tempfile::TempDir, Connection, BlobStore) {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = Connection::open_in_memory().unwrap();
        migrations::run(&mut conn).unwrap();
        let paths = AppPaths::at(dir.path().join("profile"));
        paths.ensure().unwrap();
        (dir, conn, BlobStore::new(&paths))
    }

    fn insert(conn: &Connection, kind: Kind, text: &str, blob: Option<&str>, hash: &str) -> i64 {
        clips::upsert(
            conn,
            &clips::NewClip {
                kind: Some(kind),
                text: Some(text),
                blob_hash: blob,
                hash,
                ..Default::default()
            },
        )
        .unwrap()
        .id
    }

    fn contents(path: &Path) -> std::collections::BTreeMap<String, Vec<u8>> {
        let mut archive = zip::ZipArchive::new(File::open(path).unwrap()).unwrap();
        (0..archive.len())
            .map(|index| {
                let mut entry = archive.by_index(index).unwrap();
                let name = entry.name().unwrap().to_string();
                assert!(!name.starts_with('/') && !name.contains("../") && !name.contains('\\'));
                let mut bytes = Vec::new();
                entry.read_to_end(&mut bytes).unwrap();
                (name, bytes)
            })
            .collect()
    }

    #[test]
    fn selected_payloads_are_complete_ordered_deduplicated_and_preserve_animation() {
        let (dir, conn, store) = setup();
        let full_text = format!("한글 전체 내용\n{}", "long text ".repeat(5000));
        let text = insert(&conn, Kind::Text, &full_text, None, "text");
        let png = "a".repeat(64);
        let gif = "b".repeat(64);
        let png_bytes = b"PNG original bytes";
        let gif_bytes = b"GIF89a preserved animation bytes";
        store.put_original(&png, png_bytes).unwrap();
        store.put_original(&gif, b"static fallback").unwrap();
        store.put_gif(&gif, gif_bytes).unwrap();
        let image = insert(&conn, Kind::Image, "preview", Some(&png), "image");
        let animation = insert(&conn, Kind::Image, "preview", Some(&gif), "gif");
        insert(&conn, Kind::Text, "unselected", None, "unselected");
        let target = dir.path().join("selected.zip");
        let snapshot = snapshot(&conn, &store, vec![animation, text, image, text]).unwrap();
        clips::delete(&conn, &[text, image, animation]).unwrap();
        write_archive(snapshot, &target).unwrap();
        let entries = contents(&target);
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[&format!("001-clip-{animation}.gif")], gif_bytes);
        assert_eq!(
            entries[&format!("002-clip-{text}.txt")],
            full_text.as_bytes()
        );
        assert_eq!(entries[&format!("003-clip-{image}.png")], png_bytes);
    }

    #[test]
    fn file_payloads_include_original_bytes_duplicate_names_and_nested_empty_folders() {
        let (dir, conn, store) = setup();
        let first = dir.path().join("first");
        let second = dir.path().join("second");
        std::fs::create_dir_all(first.join("empty")).unwrap();
        std::fs::create_dir_all(&second).unwrap();
        std::fs::write(first.join("보고서.txt"), "first bytes").unwrap();
        std::fs::write(second.join("보고서.txt"), "second bytes").unwrap();
        let paths = format!(
            "{}\n{}\n{}",
            first.join("보고서.txt").display(),
            second.join("보고서.txt").display(),
            first.display()
        );
        let id = insert(&conn, Kind::Files, &paths, None, "files");
        // Destination inside the selected folder must not include itself or its temp file.
        let target = first.join("download.zip");
        write_archive(snapshot(&conn, &store, vec![id]).unwrap(), &target).unwrap();
        let entries = contents(&target);
        assert_eq!(entries.len(), 5);
        assert_eq!(
            entries[&format!("001-clip-{id}/001-보고서.txt")],
            b"first bytes"
        );
        assert_eq!(
            entries[&format!("001-clip-{id}/002-보고서.txt")],
            b"second bytes"
        );
        assert!(entries.contains_key(&format!("001-clip-{id}/003-first/empty/")));
        assert!(entries.keys().all(|name| !name.contains("download.zip")));
    }

    #[test]
    fn missing_sources_or_bad_selection_never_replace_an_existing_archive() {
        let (dir, conn, store) = setup();
        let target = dir.path().join("existing.zip");
        std::fs::write(&target, "keep previous download").unwrap();
        let text = insert(&conn, Kind::Link, "https://example.test/", None, "link");
        let file = insert(
            &conn,
            Kind::Files,
            &dir.path().join("missing.txt").display().to_string(),
            None,
            "file",
        );
        assert!(
            write_archive(snapshot(&conn, &store, vec![text, file]).unwrap(), &target).is_err()
        );
        assert_eq!(std::fs::read(&target).unwrap(), b"keep previous download");
        assert!(snapshot(&conn, &store, vec![text, 999]).is_err());
        assert!(snapshot(&conn, &store, vec![0]).is_err());
        assert!(snapshot(&conn, &store, vec![]).is_err());
        let image = insert(
            &conn,
            Kind::Image,
            "",
            Some(&"c".repeat(64)),
            "missing image",
        );
        assert!(snapshot(&conn, &store, vec![image]).is_err());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn destination_cannot_replace_a_selected_source_and_safe_names_stay_inside_archive() {
        let (dir, conn, store) = setup();
        let target = dir.path().join("original.zip");
        std::fs::write(&target, "original bytes").unwrap();
        let id = insert(
            &conn,
            Kind::Files,
            &target.display().to_string(),
            None,
            "source",
        );
        assert!(write_archive(snapshot(&conn, &store, vec![id]).unwrap(), &target).is_err());
        assert_eq!(std::fs::read(&target).unwrap(), b"original bytes");
        assert_eq!(safe_name(Path::new("CON.txt")), "_CON.txt");
        assert_eq!(safe_name(Path::new("..")), "file");
        assert_eq!(safe_name(Path::new("nested/normal.txt")), "normal.txt");
    }
}
