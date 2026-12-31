use std::collections::HashSet;

use r2d2_sqlite::rusqlite::{Connection, OptionalExtension, Row, ToSql, params, params_from_iter};
use serde::{Deserialize, Serialize};

use crate::error::AppResult;

pub const COLORS: &[&str] = &["yellow", "blue", "pink", "green", "purple", "gray"];
/// CSS color input is deliberately narrow: no names, shorthand, alpha or functions.
pub fn is_hex_color(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 7 && bytes[0] == b'#' && bytes[1..].iter().all(u8::is_ascii_hexdigit)
}

pub fn is_note_color(value: &str) -> bool {
    COLORS.contains(&value) || is_hex_color(value)
}

pub const DEFAULT_W: u32 = 260;
pub const DEFAULT_H: u32 = 240;
/// Empty TipTap document.
pub const EMPTY_DOC: &str = r#"{"type":"doc","content":[{"type":"paragraph"}]}"#;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    pub id: i64,
    pub doc: String,
    pub content_text: String,
    pub color: String,
    /// Physical outer position; None until the window has been placed once.
    pub x: Option<i32>,
    pub y: Option<i32>,
    /// Logical inner size.
    pub w: u32,
    pub h: u32,
    pub monitor: Option<String>,
    pub always_on_top: bool,
    pub visible: bool,
    /// Pinned to the desktop: the window stays behind every other window (only while visible).
    pub desk: bool,
    pub z: i64,
    pub created_at: i64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
    pub title: String,
    pub content_md: String,
    /// Stored images referenced by the note, for library thumbnails.
    pub images: Vec<String>,
    /// Background image (blob hash) and how it is drawn (see `Background`).
    pub bg_hash: Option<String>,
    pub bg_tint: u8,
    pub bg_blur: bool,
    pub bg_pos: u8,
    pub bg_transparent: bool,
    pub bg_opacity: u8,
    pub bg_choices: Vec<String>,
    /// Bulk "apply to existing notes" skips this note's colour, background and opacity.
    pub bg_locked: bool,
    /// The note window shows only the title and body, read-only, until it is unlocked.
    pub edit_locked: bool,
}

/// Native window creation does not need the editor body or image references.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowState {
    pub id: i64,
    pub x: Option<i32>,
    pub y: Option<i32>,
    pub w: u32,
    pub h: u32,
    pub always_on_top: bool,
    pub z: i64,
    /// Pinned to the desktop (kept at the bottom of the window stack).
    pub desk: bool,
}

impl From<&Note> for WindowState {
    fn from(note: &Note) -> Self {
        Self { id: note.id, x: note.x, y: note.y, w: note.w, h: note.h,
            always_on_top: note.always_on_top, z: note.z, desk: note.desk }
    }
}

/// Both values are required to distinguish a restored/reused ID from its old draft.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NoteIdentity {
    pub id: i64,
    pub created_at: i64,
}

impl From<&Note> for NoteIdentity {
    fn from(note: &Note) -> Self {
        Self { id: note.id, created_at: note.created_at }
    }
}

/// Default tint over a background image, in percent (36% image clarity).
pub const DEFAULT_BG_TINT: u8 = 64;
pub const DEFAULT_BG_OPACITY: u8 = 100;
/// Full tint range; the UI displays image clarity as `100 - tint`.
pub const BG_TINT_RANGE: std::ops::RangeInclusive<i64> = 0..=100;
pub const MAX_BG_CHOICES: usize = 64;

/// Reject invalid percentages before changing any related appearance fields.
pub fn validate_opacity(value: i64) -> AppResult<u8> {
    if !(0..=100).contains(&value) {
        return Err(crate::error::AppError::Other(crate::i18n::t("err.invalidAppearance")));
    }
    Ok(value as u8)
}

/// Preserve selection order, but reject malformed/oversized input before any mutation.
pub fn validate_background_choices(choices: &[String]) -> AppResult<Vec<String>> {
    if choices.len() > MAX_BG_CHOICES || choices.iter().any(|h| !crate::blob::is_valid_hash(h)) {
        return Err(crate::error::AppError::Other("Invalid background image selection".into()));
    }
    let mut unique = Vec::new();
    for hash in choices {
        if !unique.contains(hash) { unique.push(hash.clone()); }
    }
    Ok(unique)
}

fn row_background_choices(r: &Row, index: usize, hash_index: usize) -> r2d2_sqlite::rusqlite::Result<Vec<String>> {
    let raw: String = r.get(index)?;
    let parsed = serde_json::from_str::<Vec<String>>(&raw)
        .map_err(|e| r2d2_sqlite::rusqlite::Error::FromSqlConversionFailure(index, r2d2_sqlite::rusqlite::types::Type::Text, Box::new(e)))?;
    let mut choices = validate_background_choices(&parsed)
        .map_err(|e| r2d2_sqlite::rusqlite::Error::FromSqlConversionFailure(index, r2d2_sqlite::rusqlite::types::Type::Text, Box::new(e)))?;
    match r.get::<_, Option<String>>(hash_index)? {
        Some(hash) => {
            if !crate::blob::is_valid_hash(&hash) {
                return Err(r2d2_sqlite::rusqlite::Error::FromSqlConversionFailure(
                    hash_index, r2d2_sqlite::rusqlite::types::Type::Text, "Invalid background hash".into(),
                ));
            }
            // Legacy callers/fixtures that only wrote bg_hash keep the same single-image semantics.
            if !choices.contains(&hash) {
                choices = vec![hash];
            }
        }
        None => choices.clear(),
    }
    Ok(choices)
}

/// SQLite's per-connection random generator needs no global state. Reads never call this.
pub fn random_background(conn: &Connection, bg: Option<&Background>, choices: &[String]) -> AppResult<Option<Background>> {
    let choices = validate_background_choices(choices)?;
    if choices.is_empty() { return Ok(None); }
    let index: i64 = conn.query_row("SELECT abs(random() % ?1)", [choices.len() as i64], |r| r.get(0))?;
    Ok(Some(Background {
        hash: choices[index as usize].clone(),
        tint: bg.map_or(DEFAULT_BG_TINT, |b| clamp_tint(b.tint.into())),
        blur: bg.is_some_and(|b| b.blur),
        pos: bg.map_or(50, |b| clamp_pos(b.pos.into())),
    }))
}

/// Background image settings of a note (also the export/import shape).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Background {
    pub hash: String,
    #[serde(default = "default_tint")]
    pub tint: u8,
    #[serde(default)]
    pub blur: bool,
    #[serde(default = "default_pos")]
    pub pos: u8,
}

fn default_tint() -> u8 {
    DEFAULT_BG_TINT
}

fn default_pos() -> u8 {
    50
}

fn clamp_tint(v: i64) -> u8 {
    v.clamp(*BG_TINT_RANGE.start(), *BG_TINT_RANGE.end()) as u8
}

fn clamp_pos(v: i64) -> u8 {
    v.clamp(0, 100) as u8
}

impl Background {
    pub fn sanitized(&self) -> Self {
        Self {
            hash: self.hash.clone(),
            tint: clamp_tint(self.tint.into()),
            blur: self.blur,
            pos: clamp_pos(self.pos.into()),
        }
    }
}

impl Note {
    pub fn background(&self) -> Option<Background> {
        self.bg_hash.as_ref().map(|hash| Background { hash: hash.clone(), tint: self.bg_tint, blur: self.bg_blur, pos: self.bg_pos })
    }

    pub fn effective_bg_opacity(&self) -> u8 {
        if self.bg_transparent { 0 } else { self.bg_opacity }
    }
}

const COLUMNS: &str = "id, doc, content_text, color, x, y, w, h, monitor, always_on_top, visible, z, created_at,
    updated_at, deleted_at, title, content_md, bg_hash, bg_tint, bg_blur, bg_pos,
    (SELECT group_concat(blob_hash) FROM note_blobs nb WHERE nb.note_id = notes.id), bg_transparent, bg_choices, bg_opacity, desk, bg_locked, edit_locked";

fn from_row(r: &Row) -> Result<Note, r2d2_sqlite::rusqlite::Error> {
    Ok(Note {
        id: r.get(0)?,
        doc: r.get(1)?,
        content_text: r.get(2)?,
        color: r.get(3)?,
        x: r.get(4)?,
        y: r.get(5)?,
        w: r.get(6)?,
        h: r.get(7)?,
        monitor: r.get(8)?,
        always_on_top: r.get(9)?,
        visible: r.get(10)?,
        desk: r.get(25)?,
        z: r.get(11)?,
        created_at: r.get(12)?,
        updated_at: r.get(13)?,
        deleted_at: r.get(14)?,
        title: r.get(15)?,
        content_md: r.get(16)?,
        bg_hash: r.get(17)?,
        bg_tint: r.get(18)?,
        bg_blur: r.get(19)?,
        bg_pos: r.get(20)?,
        bg_transparent: r.get(22)?,
        bg_choices: row_background_choices(r, 23, 17)?,
        bg_opacity: r.get(24)?,
        bg_locked: r.get(26)?,
        edit_locked: r.get(27)?,
        images: r
            .get::<_, Option<String>>(21)?
            .map(|s| s.split(',').map(str::to_owned).collect())
            .unwrap_or_default(),
    })
}

#[derive(Debug, Default)]
pub struct NewNote<'a> {
    pub title: &'a str,
    pub doc: Option<&'a str>,
    pub content_text: &'a str,
    pub color: Option<&'a str>,
    pub x: Option<i32>,
    pub y: Option<i32>,
    pub at: i64,
    pub bg_transparent: bool,
    pub bg_opacity: Option<u8>,
}

/// Logical size of a new note. It grows with the text size setting, so a new note holds as much
/// text for someone who reads at 20 px; smaller text keeps the usual size.
pub fn new_note_size(conn: &Connection) -> AppResult<(u32, u32)> {
    let zoom = super::settings::text_zoom(conn)?.max(1.0);
    let scaled = |side: u32| (f64::from(side) * zoom).round() as u32;
    Ok((scaled(DEFAULT_W), scaled(DEFAULT_H)))
}

pub fn create(conn: &Connection, n: &NewNote) -> AppResult<Note> {
    let color = n.color.filter(|c| is_note_color(c)).unwrap_or("yellow");
    let opacity = validate_opacity(i64::from(n.bg_opacity.unwrap_or(DEFAULT_BG_OPACITY)))?;
    let z = max_z(conn)? + 1;
    let (w, h) = new_note_size(conn)?;
    let id = conn.query_row(
        "INSERT INTO notes (doc, content_text, color, x, y, w, h, z, created_at, updated_at, title, bg_transparent, bg_opacity)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9, ?10, ?11, ?12) RETURNING id",
        params![n.doc.unwrap_or(EMPTY_DOC), n.content_text, color, n.x, n.y, w, h, z, n.at, clean_title(n.title), n.bg_transparent, opacity],
        |r| r.get::<_, i64>(0),
    )?;
    Ok(get(conn, id)?.expect("inserted note"))
}

pub fn get(conn: &Connection, id: i64) -> AppResult<Option<Note>> {
    Ok(conn.query_row(&format!("SELECT {COLUMNS} FROM notes WHERE id = ?1"), [id], from_row).optional()?)
}

const WINDOW_COLUMNS: &str = "id, x, y, w, h, always_on_top, z, desk";

fn window_from_row(r: &Row) -> r2d2_sqlite::rusqlite::Result<WindowState> {
    Ok(WindowState { id: r.get(0)?, x: r.get(1)?, y: r.get(2)?, w: r.get(3)?, h: r.get(4)?,
        always_on_top: r.get(5)?, z: r.get(6)?, desk: r.get(7)? })
}

/// Notes that belong on the desktop as windows, bottom-most first so later windows stack on top.
/// Never materialize document/text/markdown or join blob references during restoration.
pub fn visible_windows(conn: &Connection) -> AppResult<Vec<WindowState>> {
    windows_where(conn, "visible = 1 AND deleted_at IS NULL")
}

/// Notes pinned to the desktop, bottom-most first.
pub fn desk_windows(conn: &Connection) -> AppResult<Vec<WindowState>> {
    windows_where(conn, "visible = 1 AND desk = 1 AND deleted_at IS NULL")
}

fn windows_where(conn: &Connection, condition: &str) -> AppResult<Vec<WindowState>> {
    let mut stmt = conn.prepare(&format!("SELECT {WINDOW_COLUMNS} FROM notes WHERE {condition} ORDER BY z ASC"))?;
    let rows = stmt.query_map([], window_from_row)?.collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn active_window(conn: &Connection, id: i64) -> AppResult<Option<WindowState>> {
    Ok(conn.query_row(&format!("SELECT {WINDOW_COLUMNS} FROM notes WHERE id = ?1 AND deleted_at IS NULL"),
        [id], window_from_row).optional()?)
}

/// Live single-note check for restoration/reconciliation: only returns a note that is
/// still open (`visible = 1`) and not trashed (`deleted_at IS NULL`).
pub fn visible_window(conn: &Connection, id: i64) -> AppResult<Option<WindowState>> {
    Ok(conn.query_row(
        &format!("SELECT {WINDOW_COLUMNS} FROM notes WHERE id = ?1 AND visible = 1 AND deleted_at IS NULL"),
        [id],
        window_from_row,
    ).optional()?)
}

/// A hidden note is still active; a trashed or missing note cannot write a checkpoint.
pub fn active_identity(conn: &Connection, id: i64) -> AppResult<Option<NoteIdentity>> {
    Ok(conn.query_row("SELECT id, created_at FROM notes WHERE id = ?1 AND deleted_at IS NULL", [id],
        |r| Ok(NoteIdentity { id: r.get(0)?, created_at: r.get(1)? })).optional()?)
}

fn max_z(conn: &Connection) -> AppResult<i64> {
    Ok(conn.query_row("SELECT coalesce(max(z), 0) FROM notes", [], |r| r.get(0))?)
}

pub fn raise(conn: &Connection, id: i64) -> AppResult<()> {
    conn.execute("UPDATE notes SET z = (SELECT coalesce(max(z), 0) + 1 FROM notes) WHERE id = ?1", [id])?;
    Ok(())
}

pub const MAX_TITLE_CHARS: usize = 100;

fn clean_title(title: &str) -> String {
    title.trim().chars().take(MAX_TITLE_CHARS).collect()
}

/// Editor output saved on every (debounced) change.
#[derive(Debug, Default)]
pub struct Content<'a> {
    pub doc: &'a str,
    pub text: &'a str,
    pub markdown: &'a str,
    pub blobs: &'a [String],
}

fn sync_note_blobs(tx: &Connection, id: i64, blobs: &[String]) -> AppResult<()> {
    tx.execute("DELETE FROM note_blobs WHERE note_id = ?1", [id])?;
    if !blobs.is_empty() {
        let mut stmt = tx.prepare_cached("INSERT OR IGNORE INTO note_blobs (note_id, blob_hash) VALUES (?1, ?2)")?;
        for hash in blobs {
            stmt.execute(params![id, hash])?;
        }
    }
    Ok(())
}

/// Saves editor content and the set of images it references (PRD F4-6, F4-12).
/// Joins the caller's transaction if one is open (e.g. during import), otherwise opens its own.
pub fn update_content(conn: &Connection, id: i64, c: &Content, at: i64) -> AppResult<()> {
    let own_tx = if conn.is_autocommit() { Some(conn.unchecked_transaction()?) } else { None };
    let tx = conn;
    tx.execute(
        "UPDATE notes SET doc = ?2, content_text = ?3, content_md = ?4, updated_at = ?5 WHERE id = ?1",
        params![id, c.doc, c.text, c.markdown, at],
    )?;
    sync_note_blobs(tx, id, c.blobs)?;
    if let Some(own) = own_tx {
        own.commit()?;
    }
    Ok(())
}

/// The limits every stored note document must meet, whichever path wrote it. Export, the
/// native checkpoint and the editor all reject documents beyond them, so a note created past
/// them could never be saved, exported or closed again (PRD-0.2 A-02).
pub fn validate_content(c: &Content) -> AppResult<()> {
    const MAX_DOCUMENT_BYTES: usize = crate::export::MAX_DOC_BYTES;
    if c.doc.len() > MAX_DOCUMENT_BYTES || c.text.len() > MAX_DOCUMENT_BYTES
        || c.markdown.len() > MAX_DOCUMENT_BYTES || c.blobs.len() > 4096 {
        return Err(crate::error::AppError::Other("note exceeds document limits".into()));
    }
    let document_images = crate::export::document_images(c.doc)?;
    let references: std::collections::BTreeSet<String> = c.blobs.iter().cloned().collect();
    if document_images != references || c.blobs.iter().any(|h| !crate::blob::is_valid_hash(h)) {
        return Err(crate::error::AppError::Other("invalid note document or image reference".into()));
    }
    Ok(())
}

/// Commits a renderer revision as one unit, including its title and image references.
pub fn save_editor(conn: &mut Connection, id: i64, title: &str, c: &Content, at: i64) -> AppResult<()> {
    save_revision(conn, id, Some(title), c, at)
}

/// Like [`save_editor`], but `None` keeps the stored title: the note window did not touch it, so
/// its copy may be older than a rename made from the library.
/// Updates content and optional title in a single statement so `notes_fts` is reindexed once
/// and the previous multi-megabyte document is never read back just to verify existence.
pub fn save_revision(conn: &mut Connection, id: i64, title: Option<&str>, c: &Content, at: i64) -> AppResult<()> {
    validate_content(c)?;
    let tx = conn.transaction()?;
    let updated = match title {
        Some(title) => tx.execute(
            "UPDATE notes SET doc = ?2, content_text = ?3, content_md = ?4, title = ?5, updated_at = ?6
             WHERE id = ?1 AND deleted_at IS NULL",
            params![id, c.doc, c.text, c.markdown, clean_title(title), at],
        )?,
        None => tx.execute(
            "UPDATE notes SET doc = ?2, content_text = ?3, content_md = ?4, updated_at = ?5
             WHERE id = ?1 AND deleted_at IS NULL",
            params![id, c.doc, c.text, c.markdown, at],
        )?,
    };
    if updated == 0 {
        return Err(crate::error::AppError::Other(crate::i18n::t("err.noteNotFound")));
    }
    sync_note_blobs(&tx, id, c.blobs)?;
    tx.commit()?;
    Ok(())
}

#[derive(Debug, Clone, Copy)]
pub struct Geometry {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
}

pub fn update_geometry(conn: &Connection, id: i64, g: Geometry, monitor: Option<&str>) -> AppResult<()> {
    conn.execute(
        "UPDATE notes SET x = ?2, y = ?3, w = ?4, h = ?5, monitor = ?6 WHERE id = ?1",
        params![id, g.x, g.y, g.w, g.h, monitor],
    )?;
    Ok(())
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Patch {
    pub title: Option<String>,
    pub color: Option<String>,
    pub always_on_top: Option<bool>,
    /// Background image hash; an empty string removes the background.
    pub background: Option<String>,
    pub background_choices: Option<Vec<String>>,
    pub bg_tint: Option<i64>,
    pub bg_blur: Option<bool>,
    pub bg_pos: Option<i64>,
    pub bg_transparent: Option<bool>,
    pub bg_opacity: Option<i64>,
    pub bg_locked: Option<bool>,
    pub edit_locked: Option<bool>,
}

pub fn patch(conn: &Connection, id: i64, p: &Patch, at: i64) -> AppResult<()> {
    let choices = p.background_choices.as_deref().map(validate_background_choices).transpose()?;
    let opacity = p.bg_opacity.map(validate_opacity).transpose()?;
    if let Some(title) = p.title.as_deref() {
        conn.execute("UPDATE notes SET title = ?2, updated_at = ?3 WHERE id = ?1", params![id, clean_title(title), at])?;
    }
    if let Some(color) = p.color.as_deref().filter(|c| is_note_color(c)) {
        conn.execute("UPDATE notes SET color = ?2, updated_at = ?3 WHERE id = ?1", params![id, color, at])?;
    }
    if let Some(on_top) = p.always_on_top {
        // Keeping a note on top takes it off the desktop pin (see `set_desk`).
        conn.execute("UPDATE notes SET always_on_top = ?2, desk = (desk AND NOT ?2) WHERE id = ?1", params![id, on_top])?;
    }
    if let Some(choices) = choices {
        let background = get(conn, id)?.and_then(|n| n.background());
        let selected = random_background(conn, background.as_ref(), &choices)?;
        set_background_with_choices(conn, id, selected.as_ref(), &choices)?;
        conn.execute("UPDATE notes SET updated_at = ?2 WHERE id = ?1", params![id, at])?;
    } else { match p.background.as_deref() {
        Some("") => {
            conn.execute("UPDATE notes SET bg_hash = NULL, bg_choices = '[]', updated_at = ?2 WHERE id = ?1", params![id, at])?;
        }
        Some(hash) if crate::blob::is_valid_hash(hash) => {
            conn.execute("UPDATE notes SET bg_hash = ?2, bg_choices = ?4, updated_at = ?3 WHERE id = ?1",
                params![id, hash, at, serde_json::to_string(&[hash])?])?;
        }
        _ => {}
    } }
    if let Some(tint) = p.bg_tint {
        conn.execute("UPDATE notes SET bg_tint = ?2 WHERE id = ?1", params![id, clamp_tint(tint)])?;
    }
    if let Some(blur) = p.bg_blur {
        conn.execute("UPDATE notes SET bg_blur = ?2 WHERE id = ?1", params![id, blur])?;
    }
    if let Some(pos) = p.bg_pos {
        conn.execute("UPDATE notes SET bg_pos = ?2 WHERE id = ?1", params![id, clamp_pos(pos)])?;
    }
    if let Some(transparent) = p.bg_transparent {
        conn.execute("UPDATE notes SET bg_transparent = ?2, updated_at = ?3 WHERE id = ?1", params![id, transparent, at])?;
    }
    if let Some(opacity) = opacity {
        conn.execute("UPDATE notes SET bg_opacity = ?2, updated_at = ?3 WHERE id = ?1", params![id, opacity, at])?;
    }
    if let Some(locked) = p.bg_locked {
        set_background_lock(conn, id, locked)?;
    }
    if let Some(locked) = p.edit_locked {
        set_edit_lock(conn, id, locked)?;
    }
    Ok(())
}

/// A preference about bulk changes, not content: it leaves `updated_at` alone.
pub fn set_background_lock(conn: &Connection, id: i64, locked: bool) -> AppResult<()> {
    conn.execute("UPDATE notes SET bg_locked = ?2 WHERE id = ?1", params![id, locked])?;
    Ok(())
}

/// Locking a note is not an edit either: it leaves `updated_at` alone.
pub fn set_edit_lock(conn: &Connection, id: i64, locked: bool) -> AppResult<()> {
    conn.execute("UPDATE notes SET edit_locked = ?2 WHERE id = ?1", params![id, locked])?;
    Ok(())
}

/// Notes a bulk appearance change applies to: everything outside the trash that is not locked.
const BULK_TARGETS: &str = "deleted_at IS NULL AND bg_locked = 0";

pub fn count_bulk_targets(conn: &Connection) -> AppResult<i64> {
    Ok(conn.query_row(&format!("SELECT count(*) FROM notes WHERE {BULK_TARGETS}"), [], |r| r.get(0))?)
}

fn bulk_target_ids(conn: &Connection) -> AppResult<Vec<i64>> {
    let mut stmt = conn.prepare(&format!("SELECT id FROM notes WHERE {BULK_TARGETS}"))?;
    Ok(stmt.query_map([], |r| r.get(0))?.collect::<Result<_, _>>()?)
}

/// Sets (or clears) the whole background at once. Joins the caller's transaction if one is
/// open. The hash must already be validated by the caller. Test fixtures only.
#[cfg(test)]
pub fn set_background(conn: &Connection, id: i64, bg: Option<&Background>) -> AppResult<()> {
    let choices: Vec<String> = bg.map(|b| vec![b.hash.clone()]).unwrap_or_default();
    set_background_with_choices(conn, id, bg, &choices)
}

/// Restores an already selected image without rerolling (import, migration, or persistence).
pub fn set_background_with_choices(conn: &Connection, id: i64, bg: Option<&Background>, choices: &[String]) -> AppResult<()> {
    let choices = validate_background_choices(choices)?;
    if bg.is_some_and(|b| !choices.contains(&b.hash)) || (bg.is_none() && !choices.is_empty()) {
        return Err(crate::error::AppError::Other("Selected background is outside its image selection".into()));
    }
    match bg {
        Some(b) => conn.execute(
            "UPDATE notes SET bg_hash = ?2, bg_tint = ?3, bg_blur = ?4, bg_pos = ?5, bg_choices = ?6 WHERE id = ?1",
            params![id, b.hash, clamp_tint(b.tint.into()), b.blur, clamp_pos(b.pos.into()), serde_json::to_string(&choices)?],
        )?,
        None => conn.execute("UPDATE notes SET bg_hash = NULL, bg_choices = '[]' WHERE id = ?1", [id])?,
    };
    Ok(())
}

/// Applies `bg` (or clears background if `None`) across all non-trashed notes and returns their
/// IDs. Test fixtures only.
#[cfg(test)]
pub fn set_background_all(conn: &Connection, bg: Option<&Background>, at: i64) -> AppResult<Vec<i64>> {
    let choices = bg.map(|b| vec![b.hash.clone()]).unwrap_or_default();
    set_background_choices_all(conn, bg, &choices, at)
}

pub fn set_background_choices_all(conn: &Connection, bg: Option<&Background>, choices: &[String], at: i64) -> AppResult<Vec<i64>> {
    let choices = validate_background_choices(choices)?;
    if bg.is_some_and(|b| !choices.contains(&b.hash)) || (bg.is_none() && !choices.is_empty()) {
        return Err(crate::error::AppError::Other("Selected background is outside its image selection".into()));
    }
    let own_tx = if conn.is_autocommit() { Some(conn.unchecked_transaction()?) } else { None };
    let ids = bulk_target_ids(conn)?;
    for id in &ids {
        let selected = random_background(conn, bg, &choices)?;
        set_background_with_choices(conn, *id, selected.as_ref(), &choices)?;
        conn.execute("UPDATE notes SET updated_at = ?2 WHERE id = ?1", params![id, at])?;
    }
    if let Some(tx) = own_tx { tx.commit()?; }
    Ok(ids)
}

pub fn set_transparency(conn: &Connection, id: i64, transparent: bool) -> AppResult<()> {
    conn.execute("UPDATE notes SET bg_transparent = ?2 WHERE id = ?1", params![id, transparent])?;
    Ok(())
}

pub fn set_transparency_all(conn: &Connection, transparent: bool, at: i64) -> AppResult<Vec<i64>> {
    let ids = bulk_target_ids(conn)?;
    conn.execute(&format!("UPDATE notes SET bg_transparent = ?1, updated_at = ?2 WHERE {BULK_TARGETS}"), params![transparent, at])?;
    Ok(ids)
}

pub fn set_opacity(conn: &Connection, id: i64, opacity: u8) -> AppResult<()> {
    let opacity = validate_opacity(i64::from(opacity))?;
    conn.execute("UPDATE notes SET bg_opacity = ?2 WHERE id = ?1", params![id, opacity])?;
    Ok(())
}

/// Explicit slider application also clears the legacy full-transparency override.
pub fn set_opacity_all(conn: &Connection, opacity: u8, at: i64) -> AppResult<Vec<i64>> {
    let opacity = validate_opacity(i64::from(opacity))?;
    let ids = bulk_target_ids(conn)?;
    conn.execute(&format!("UPDATE notes SET bg_opacity = ?1, bg_transparent = 0, updated_at = ?2 WHERE {BULK_TARGETS}"), params![opacity, at])?;
    Ok(ids)
}

/// Applies `color` across all non-trashed notes and returns their IDs.
pub fn set_color_all(conn: &Connection, color: &str, at: i64) -> AppResult<Vec<i64>> {
    if !is_note_color(color) {
        return Err(crate::error::AppError::Other(format!("unknown note color: {color}")));
    }
    let ids = bulk_target_ids(conn)?;
    conn.execute(&format!("UPDATE notes SET color = ?1, updated_at = ?2 WHERE {BULK_TARGETS}"), params![color, at])?;
    Ok(ids)
}

/// Blob hashes used as note backgrounds (trash included, so restoring keeps the image).
/// These are not in `note_blobs`, which mirrors the document's images only.
pub fn background_blobs(conn: &Connection) -> AppResult<HashSet<String>> {
    let mut stmt = conn.prepare("SELECT DISTINCT bg_hash FROM notes WHERE bg_hash IS NOT NULL")?;
    let mut set = stmt.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<HashSet<_>, _>>()?;
    // Retained pre-v6 backups are read-only and must remain readable by image GC.
    let has_choices: bool = conn.prepare("SELECT 1 FROM pragma_table_info('notes') WHERE name = 'bg_choices'")?.exists([])?;
    if has_choices {
        let mut stmt = conn.prepare("SELECT bg_choices FROM notes")?;
        for row in stmt.query_map([], |r| r.get::<_, String>(0))? {
            let choices: Vec<String> = serde_json::from_str(&row?)?;
            // Do not truncate references during GC, even if a future version stores more.
            set.extend(choices);
        }
    }
    if set.iter().any(|h| !crate::blob::is_valid_hash(h)) {
        return Err(crate::error::AppError::Other("Invalid background reference; image cleanup was skipped".into()));
    }
    Ok(set)
}

/// Hides or shows a note. Its place on the desktop (`desk`) is kept, so a hidden pinned note
/// comes back pinned.
pub fn set_visible(conn: &Connection, id: i64, visible: bool) -> AppResult<()> {
    conn.execute("UPDATE notes SET visible = ?2 WHERE id = ?1", params![id, visible])?;
    Ok(())
}

/// Attaching keeps the note visible; detaching leaves it visible as an ordinary window.
/// Returns false for a missing or trashed note.
pub fn set_desk(conn: &Connection, id: i64, desk: bool) -> AppResult<bool> {
    Ok(conn.execute(
        // Pinned and "always on top" contradict each other: pinning gives the latter up.
        "UPDATE notes SET desk = ?2, visible = (visible OR ?2), always_on_top = (always_on_top AND NOT ?2)
         WHERE id = ?1 AND deleted_at IS NULL",
        params![id, desk],
    )? == 1)
}

/// Soft delete: moves the note to the trash (PRD F4-11).
pub fn trash(conn: &Connection, id: i64, at: i64) -> AppResult<()> {
    conn.execute("UPDATE notes SET deleted_at = ?2, visible = 0, desk = 0 WHERE id = ?1", params![id, at])?;
    Ok(())
}

/// Library filters (PRD F5-1).
#[derive(Debug, Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Filter {
    #[default]
    All,
    Desktop,
    Hidden,
    Trash,
}

#[derive(Debug, Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Sort {
    #[default]
    Updated,
    Created,
    Color,
}

pub fn list(conn: &Connection, filter: Filter, query: Option<&str>, sort: Sort) -> AppResult<Vec<Note>> {
    let mut wheres = vec![match filter {
        Filter::All => "deleted_at IS NULL",
        Filter::Desktop => "deleted_at IS NULL AND visible = 1",
        Filter::Hidden => "deleted_at IS NULL AND visible = 0",
        Filter::Trash => "deleted_at IS NOT NULL",
    }];
    let mut args: Vec<Box<dyn ToSql>> = Vec::new();
    let search =
        query.and_then(|q| super::clips::search_condition(q, "notes_fts", &["title", "content_text"], &[], &mut args));
    if let Some(cond) = search.as_deref() {
        wheres.push(cond);
    }
    let order = match sort {
        Sort::Updated => "updated_at DESC",
        Sort::Created => "created_at DESC",
        Sort::Color => "color, updated_at DESC",
    };
    let sql = format!("SELECT {COLUMNS} FROM notes WHERE {} ORDER BY {order}, id DESC", wheres.join(" AND "));
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params_from_iter(args.iter().map(|a| a.as_ref())), from_row)?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

/// Bounded library projection. Full documents remain available through get/list for editing/export.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteSummary {
    pub id: i64,
    pub title: String,
    pub content_text: String,
    pub color: String,
    pub always_on_top: bool,
    pub visible: bool,
    pub desk: bool,
    pub created_at: i64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
    pub bg_hash: Option<String>,
    pub bg_tint: u8,
    pub bg_blur: bool,
    pub bg_pos: u8,
    pub bg_transparent: bool,
    pub bg_opacity: u8,
    pub bg_choices: Vec<String>,
    pub images: Vec<String>,
    pub image_count: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SummaryPage {
    pub items: Vec<NoteSummary>,
    pub next_offset: Option<u32>,
}

fn page_query(filter: Filter, query: Option<&str>, sort: Sort, offset: u32, limit: u32) -> (String, Vec<Box<dyn ToSql>>) {
    let mut wheres = vec![match filter {
        Filter::All => "deleted_at IS NULL",
        Filter::Desktop => "deleted_at IS NULL AND visible = 1",
        Filter::Hidden => "deleted_at IS NULL AND visible = 0",
        Filter::Trash => "deleted_at IS NOT NULL",
    }];
    let mut args: Vec<Box<dyn ToSql>> = Vec::new();
    let search = query.and_then(|q| super::clips::search_condition(q, "notes_fts", &["title", "content_text"], &[], &mut args));
    if let Some(cond) = search.as_deref() { wheres.push(cond); }
    let order = match sort {
        Sort::Updated => "updated_at DESC",
        Sort::Created => "created_at DESC",
        Sort::Color => "color, updated_at DESC",
    };
    let limit = limit.clamp(1, 999);
    let sql = format!(
        "SELECT id, title, substr(content_text, 1, 400), color, always_on_top, visible,
         created_at, updated_at, deleted_at, bg_hash, bg_tint, bg_blur, bg_pos,
         (SELECT group_concat(blob_hash) FROM
            (SELECT blob_hash FROM note_blobs WHERE note_id = notes.id ORDER BY blob_hash LIMIT 3)),
         (SELECT count(*) FROM note_blobs WHERE note_id = notes.id), bg_transparent, bg_choices, bg_opacity, desk
         FROM notes WHERE {} ORDER BY {order}, id DESC LIMIT ? OFFSET ?", wheres.join(" AND "));
    args.push(Box::new(limit + 1));
    args.push(Box::new(offset));
    (sql, args)
}

/// Performance evidence uses the exact production SQL and bindings, including subqueries.
#[cfg(test)]
pub(crate) fn explain_page(conn: &Connection, filter: Filter, query: Option<&str>, sort: Sort, offset: u32, limit: u32) -> AppResult<(String, Vec<String>)> {
    let (sql, args) = page_query(filter, query, sort, offset, limit);
    let mut stmt = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}"))?;
    let plan = stmt.query_map(params_from_iter(args.iter().map(|a| a.as_ref())), |r| r.get::<_, String>(3))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok((sql, plan))
}

pub fn page(conn: &Connection, filter: Filter, query: Option<&str>, sort: Sort, offset: u32, limit: u32) -> AppResult<SummaryPage> {
    let limit = limit.clamp(1, 999);
    let (sql, args) = page_query(filter, query, sort, offset, limit);
    let mut stmt = conn.prepare(&sql)?;
    let mut items = stmt.query_map(params_from_iter(args.iter().map(|a| a.as_ref())), |r| {
        Ok(NoteSummary {
            id: r.get(0)?, title: r.get(1)?, content_text: r.get(2)?, color: r.get(3)?,
            always_on_top: r.get(4)?, visible: r.get(5)?, desk: r.get(18)?, created_at: r.get(6)?, updated_at: r.get(7)?,
            deleted_at: r.get(8)?, bg_hash: r.get(9)?, bg_tint: r.get(10)?, bg_blur: r.get(11)?, bg_pos: r.get(12)?,
            images: r.get::<_, Option<String>>(13)?.map(|s| s.split(',').map(str::to_owned).collect()).unwrap_or_default(),
            image_count: r.get::<_, i64>(14)?.max(0) as u64,
            bg_transparent: r.get(15)?,
            bg_choices: row_background_choices(r, 16, 9)?,
            bg_opacity: r.get(17)?,
        })
    })?.collect::<Result<Vec<_>, _>>()?;
    let next_offset = if items.len() > limit as usize { Some(offset.saturating_add(limit)) } else { None };
    items.truncate(limit as usize);
    Ok(SummaryPage { items, next_offset })
}

/// Brings a note back from the trash (hidden; the user can show it from the library).
pub fn restore(conn: &Connection, id: i64) -> AppResult<()> {
    conn.execute("UPDATE notes SET deleted_at = NULL WHERE id = ?1", [id])?;
    Ok(())
}

pub fn purge(conn: &Connection, id: i64) -> AppResult<()> {
    // Enforce the precondition in the mutation itself, not in a stale UI/read snapshot.
    if conn.execute("DELETE FROM notes WHERE id = ?1 AND deleted_at IS NOT NULL", [id])? == 1 {
        return Ok(());
    }
    let exists: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM notes WHERE id = ?1)", [id], |r| r.get(0))?;
    Err(crate::error::AppError::Other(crate::i18n::t(if exists { "err.noteNotTrashed" } else { "err.noteNotFound" })))
}

/// Permanently deletes notes that have been in the trash since before `cutoff` (PRD F4-11).
#[cfg(test)]
pub fn purge_trash_before(conn: &Connection, cutoff: i64) -> AppResult<usize> {
    Ok(conn.execute("DELETE FROM notes WHERE deleted_at IS NOT NULL AND deleted_at < ?1", [cutoff])?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::migrations;

    fn conn() -> Connection {
        let mut c = Connection::open_in_memory().unwrap();
        migrations::run(&mut c).unwrap();
        c
    }

    #[test]
    fn shared_content_limits_reject_oversized_documents() {
        let paragraphs: Vec<_> = (0..60_000).map(|_| serde_json::json!({ "type": "paragraph", "content": [{ "type": "text", "text": "line" }] })).collect();
        let doc = serde_json::json!({ "type": "doc", "content": paragraphs }).to_string();
        assert!(validate_content(&Content { doc: &doc, text: "line", markdown: "line", blobs: &[] }).is_err(), "node budget");
        let huge = "a".repeat(crate::export::MAX_DOC_BYTES + 1);
        assert!(validate_content(&Content { doc: EMPTY_DOC, text: &huge, markdown: "", blobs: &[] }).is_err(), "byte budget");
        let doc = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"ok"}]}]}"#;
        validate_content(&Content { doc, text: "ok", markdown: "ok", blobs: &[] }).unwrap();
    }

    #[test]
    fn opacity_patch_preserves_content_and_image_controls_and_rejects_invalid_input_first() {
        let c = conn();
        let note = create(&c, &NewNote { title: "title", content_text: "body", bg_transparent: true, at: 1, ..Default::default() }).unwrap();
        let background = Background { hash: "a".repeat(64), tint: 36, blur: true, pos: 0 };
        set_background(&c, note.id, Some(&background)).unwrap();
        assert_eq!((note.bg_opacity, note.effective_bg_opacity()), (100, 0));
        for opacity in [0, 50, 100] {
            patch(&c, note.id, &Patch { bg_opacity: Some(opacity), bg_transparent: Some(false), ..Default::default() }, 2).unwrap();
            let current = get(&c, note.id).unwrap().unwrap();
            assert_eq!((current.bg_opacity, current.effective_bg_opacity()), (opacity as u8, opacity as u8));
            assert_eq!((current.title.as_str(), current.content_text.as_str(), current.doc.as_str()), ("title", "body", EMPTY_DOC));
            assert_eq!(current.background(), Some(background.clone()));
            assert_eq!(current.bg_choices, vec![background.hash.clone()]);
            assert_eq!(page(&c, Filter::All, None, Sort::Updated, 0, 50).unwrap().items[0].bg_opacity, opacity as u8);
        }
        for invalid in [-1, 101, i64::MAX] {
            assert!(patch(&c, note.id, &Patch {
                title: Some("must not change".into()), bg_transparent: Some(true), bg_opacity: Some(invalid), ..Default::default()
            }, 99).is_err());
            let current = get(&c, note.id).unwrap().unwrap();
            assert_eq!((current.title.as_str(), current.bg_opacity, current.bg_transparent, current.updated_at), ("title", 100, false, 2));
        }
        assert!(create(&c, &NewNote { bg_opacity: Some(101), ..Default::default() }).is_err());
        assert_eq!(c.query_row("SELECT count(*) FROM notes", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
        patch(&c, note.id, &Patch { bg_opacity: Some(37), bg_transparent: Some(true), ..Default::default() }, 3).unwrap();
        let transparent = get(&c, note.id).unwrap().unwrap();
        assert_eq!((transparent.bg_opacity, transparent.effective_bg_opacity()), (37, 0));
        patch(&c, note.id, &Patch { bg_transparent: Some(false), ..Default::default() }, 4).unwrap();
        assert_eq!(get(&c, note.id).unwrap().unwrap().effective_bg_opacity(), 37);
    }

    #[test]
    fn transparency_is_independent_of_images_and_bulk_changes_skip_trash() {
        let c = conn();
        let first = create(&c, &NewNote { bg_transparent: true, at: 1, ..Default::default() }).unwrap();
        let second = create(&c, &NewNote { at: 2, ..Default::default() }).unwrap();
        let trashed = create(&c, &NewNote { at: 3, ..Default::default() }).unwrap();
        trash(&c, trashed.id, 4).unwrap();
        assert!(first.bg_transparent);
        let changed = set_transparency_all(&c, true, 5).unwrap();
        assert_eq!(changed.len(), 2);
        assert!(get(&c, second.id).unwrap().unwrap().bg_transparent);
        assert!(!get(&c, trashed.id).unwrap().unwrap().bg_transparent);
        patch(&c, first.id, &Patch { bg_transparent: Some(false), ..Default::default() }, 6).unwrap();
        update_content(&c, first.id, &Content { doc: EMPTY_DOC, ..Default::default() }, 7).unwrap();
        let summary = page(&c, Filter::All, None, Sort::Created, 0, 50).unwrap();
        assert!(!summary.items.iter().find(|n| n.id == first.id).unwrap().bg_transparent);
        assert!(summary.items.iter().find(|n| n.id == second.id).unwrap().bg_transparent);
        let bg = Background { hash: "a".repeat(64), tint: 64, blur: false, pos: 50 };
        set_background_all(&c, Some(&bg), 8).unwrap();
        assert!(set_background_all(&c, Some(&Background { hash: "invalid".into(), ..bg.clone() }), 9).is_err());
        assert_eq!(get(&c, first.id).unwrap().unwrap().background(), Some(bg));
    }

    #[test]
    fn editor_failure_rolls_back_body_title_and_images_and_can_retry() {
        let mut c = conn();
        let n = create(&c, &NewNote { content_text: "previous", at: 1, ..Default::default() }).unwrap();
        let hash = "a".repeat(64);
        let doc = serde_json::json!({"type":"doc","content":[{"type":"image","attrs":{"src":format!("http://mmblob.localhost/orig/{hash}")}}]}).to_string();
        let content = Content { doc: &doc, text: "new", markdown: "new", blobs: std::slice::from_ref(&hash) };
        c.execute_batch("CREATE TRIGGER fail_title BEFORE UPDATE OF title ON notes BEGIN SELECT RAISE(FAIL, 'injected disk failure'); END;").unwrap();
        assert!(save_editor(&mut c, n.id, "new title", &content, 2).is_err());
        let previous = get(&c, n.id).unwrap().unwrap();
        assert_eq!(previous.content_text, "previous");
        assert!(previous.images.is_empty());
        assert!(previous.title.is_empty());
        c.execute_batch("DROP TRIGGER fail_title;").unwrap();
        save_editor(&mut c, n.id, "new title", &content, 3).unwrap();
        let saved = get(&c, n.id).unwrap().unwrap();
        assert_eq!(saved.title, "new title");
        assert_eq!(saved.doc, doc);
        assert_eq!(saved.images, std::slice::from_ref(&hash));
        trash(&c, n.id, 4).unwrap();
        assert!(save_editor(&mut c, n.id, "stale", &content, 5).is_err());
        assert_eq!(get(&c, n.id).unwrap().unwrap().title, "new title");
    }

    #[test]
    fn saving_only_the_body_keeps_a_title_renamed_elsewhere() {
        let mut c = conn();
        let n = create(&c, &NewNote { content_text: "previous", at: 1, ..Default::default() }).unwrap();
        patch(&c, n.id, &Patch { title: Some("renamed".into()), ..Default::default() }, 2).unwrap();
        let doc = serde_json::json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"body"}]}]}).to_string();
        let content = Content { doc: &doc, text: "body", markdown: "body", blobs: &[] };
        save_revision(&mut c, n.id, None, &content, 3).unwrap();
        let saved = get(&c, n.id).unwrap().unwrap();
        assert_eq!((saved.title.as_str(), saved.content_text.as_str()), ("renamed", "body"));
        save_revision(&mut c, n.id, Some("typed"), &content, 4).unwrap();
        assert_eq!(get(&c, n.id).unwrap().unwrap().title, "typed");
    }

    #[test]
    fn create_stacks_and_lists_visible() {
        let c = conn();
        let a = create(&c, &NewNote { content_text: "a", at: 1, ..Default::default() }).unwrap();
        let b = create(&c, &NewNote { content_text: "b", color: Some("bogus"), at: 2, ..Default::default() }).unwrap();
        assert_eq!((a.color.as_str(), b.color.as_str()), ("yellow", "yellow"));
        assert!(b.z > a.z);
        raise(&c, a.id).unwrap();
        let ids: Vec<i64> = visible_windows(&c).unwrap().iter().map(|n| n.id).collect();
        assert_eq!(ids, [b.id, a.id]);

        set_visible(&c, b.id, false).unwrap();
        trash(&c, a.id, 5).unwrap();
        assert!(visible_windows(&c).unwrap().is_empty());
    }

    #[test]
    fn desk_notes_stay_pinned_while_hidden_and_are_windows_only_when_visible() {
        let c = conn();
        let ids = |rows: Vec<WindowState>| rows.into_iter().map(|w| w.id).collect::<Vec<_>>();
        let a = create(&c, &NewNote { at: 1, ..Default::default() }).unwrap();
        let b = create(&c, &NewNote { at: 2, ..Default::default() }).unwrap();
        patch(&c, b.id, &Patch { always_on_top: Some(true), ..Default::default() }, 3).unwrap();
        assert!(set_desk(&c, b.id, true).unwrap());
        let restored: Vec<_> = visible_windows(&c).unwrap().iter().map(|w| (w.id, w.desk, w.always_on_top)).collect();
        assert_eq!(restored, [(a.id, false, false), (b.id, true, false)],
            "a pinned note is still a window, and pinning gives up always-on-top");
        assert_eq!(ids(desk_windows(&c).unwrap()), [b.id]);
        let listed = page(&c, Filter::Desktop, None, Sort::Created, 0, 10).unwrap().items;
        assert!(listed.iter().any(|n| n.id == b.id && n.visible && n.desk));
        assert!(listed.iter().any(|n| n.id == a.id && n.visible && !n.desk));

        // Hiding closes the window but remembers where the note was placed.
        set_visible(&c, b.id, false).unwrap();
        assert!(desk_windows(&c).unwrap().is_empty());
        assert_eq!(ids(visible_windows(&c).unwrap()), [a.id]);
        assert!(get(&c, b.id).unwrap().unwrap().desk);
        set_visible(&c, b.id, true).unwrap();
        assert_eq!(ids(desk_windows(&c).unwrap()), [b.id], "a hidden pinned note comes back pinned");
        set_visible(&c, b.id, false).unwrap();
        // Attaching a hidden note puts it back on the desktop; detaching leaves an ordinary window.
        assert!(set_desk(&c, b.id, true).unwrap());
        assert!(get(&c, b.id).unwrap().unwrap().visible);
        assert!(set_desk(&c, b.id, false).unwrap());
        assert_eq!(ids(visible_windows(&c).unwrap()), [a.id, b.id]);
        // Keeping a pinned note on top unpins it.
        assert!(set_desk(&c, b.id, true).unwrap());
        patch(&c, b.id, &Patch { always_on_top: Some(true), ..Default::default() }, 4).unwrap();
        let on_top = get(&c, b.id).unwrap().unwrap();
        assert!(on_top.always_on_top && !on_top.desk);

        assert!(set_desk(&c, a.id, true).unwrap());
        trash(&c, a.id, 5).unwrap();
        assert!(!get(&c, a.id).unwrap().unwrap().desk);
        assert!(!set_desk(&c, a.id, true).unwrap(), "trashed notes cannot be attached");
        assert!(!set_desk(&c, 9999, true).unwrap());
        assert!(desk_windows(&c).unwrap().is_empty());
        assert!(c.execute("UPDATE notes SET desk = 2", []).is_err());
    }

    #[test]
    fn a_new_note_grows_with_the_text_size_setting() {
        let c = conn();
        let size_at = |font: u32| {
            super::super::settings::set(&c, super::super::settings::FONT_SIZE, &font).unwrap();
            let note = create(&c, &NewNote::default()).unwrap();
            (note.w, note.h)
        };
        assert_eq!(size_at(20), (400, 369));
        assert_eq!(size_at(13), (DEFAULT_W, DEFAULT_H));
        assert_eq!(size_at(11), (DEFAULT_W, DEFAULT_H));
    }

    #[test]
    fn window_projection_keeps_geometry_order_and_filters_without_editor_payload() {
        let c = conn();
        let a = create(&c, &NewNote { at: 1, ..Default::default() }).unwrap();
        let b = create(&c, &NewNote { at: 2, ..Default::default() }).unwrap();
        let hidden = create(&c, &NewNote { at: 3, ..Default::default() }).unwrap();
        let trashed = create(&c, &NewNote { at: 4, ..Default::default() }).unwrap();
        update_geometry(&c, a.id, Geometry { x: -1200, y: 75, w: 420, h: 360 }, Some("secondary")).unwrap();
        patch(&c, a.id, &Patch { always_on_top: Some(true), ..Default::default() }, 5).unwrap();
        raise(&c, a.id).unwrap();
        set_visible(&c, hidden.id, false).unwrap();
        trash(&c, trashed.id, 6).unwrap();
        // Exercise deleted_at independently of visibility, as a restored legacy DB may.
        c.execute("UPDATE notes SET visible = 1 WHERE id = ?1", [trashed.id]).unwrap();
        let expected = [WindowState::from(&b), WindowState::from(&get(&c, a.id).unwrap().unwrap())];
        assert_eq!(visible_windows(&c).unwrap(), expected);
        assert_eq!((expected[1].x, expected[1].y, expected[1].w, expected[1].h, expected[1].always_on_top),
            (Some(-1200), Some(75), 420, 360, true));
        assert_eq!((expected[0].x, expected[0].y, expected[0].w, expected[0].h),
            (None, None, DEFAULT_W, DEFAULT_H));

        // These deliberately unreadable editor fields make a full Note query fail.
        // Native layout still needs only its fixed-size fields, even without blob metadata.
        c.execute_batch("UPDATE notes SET doc = zeroblob(1024), content_md = zeroblob(1024), bg_choices = 'invalid';
            DROP TABLE note_blobs;").unwrap();
        assert!(get(&c, a.id).is_err());
        assert_eq!(visible_windows(&c).unwrap(), expected);
        assert_eq!(active_window(&c, a.id).unwrap(), Some(expected[1]));
        assert_eq!(active_window(&c, hidden.id).unwrap(), Some(WindowState::from(&hidden)));
        assert_eq!(active_window(&c, trashed.id).unwrap(), None);
        assert_eq!(active_window(&c, i64::MAX).unwrap(), None);
    }

    #[test]
    fn active_identity_excludes_trash_and_tracks_reused_ids_without_content_reads() {
        let c = conn();
        let note = create(&c, &NewNote { at: 123, ..Default::default() }).unwrap();
        let identity = NoteIdentity::from(&note);
        set_visible(&c, note.id, false).unwrap();
        c.execute("UPDATE notes SET doc = zeroblob(1024), bg_choices = 'invalid' WHERE id = ?1", [note.id]).unwrap();
        assert!(get(&c, note.id).is_err());
        assert_eq!(active_identity(&c, note.id).unwrap(), Some(identity));
        trash(&c, note.id, 200).unwrap();
        assert_eq!(active_identity(&c, note.id).unwrap(), None);
        restore(&c, note.id).unwrap();
        assert_eq!(active_identity(&c, note.id).unwrap(), Some(identity));
        // Restoring another database can reuse the numeric ID with a new creation identity.
        c.execute("UPDATE notes SET created_at = 456 WHERE id = ?1", [note.id]).unwrap();
        assert_eq!(active_identity(&c, note.id).unwrap(), Some(NoteIdentity { id: note.id, created_at: 456 }));
        trash(&c, note.id, 500).unwrap();
        purge(&c, note.id).unwrap();
        assert_eq!(active_identity(&c, note.id).unwrap(), None);
    }

    #[test]
    fn content_tracks_blob_refs_and_fts() {
        let c = conn();
        let n = create(&c, &NewNote { content_text: "", at: 1, ..Default::default() }).unwrap();
        update_content(&c, n.id, &Content { doc: "{}", text: "디자인 리뷰", blobs: &["h1".into(), "h2".into()], ..Default::default() }, 2).unwrap();
        update_content(&c, n.id, &Content { doc: "{}", text: "디자인 리뷰 완료", blobs: &["h2".into()], ..Default::default() }, 3).unwrap();
        let refs: Vec<String> =
            c.prepare("SELECT blob_hash FROM note_blobs").unwrap().query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
        assert_eq!(refs, ["h2"]);
        assert_eq!(get(&c, n.id).unwrap().unwrap().images, ["h2"]);
        let hit: i64 = c.query_row("SELECT count(*) FROM notes_fts WHERE notes_fts MATCH '\"리뷰 완료\"'", [], |r| r.get(0)).unwrap();
        assert_eq!(hit, 1);
    }

    #[test]
    fn custom_hex_colors_support_create_patch_and_bulk_without_expanding_css_syntax() {
        let c = conn();
        for color in ["#000000", "#FFFFFF", "#aB12Ef"] {
            assert!(is_note_color(color));
            let note = create(&c, &NewNote { content_text: "keep content", color: Some(color), ..Default::default() }).unwrap();
            assert_eq!(note.color, color);
            patch(&c, note.id, &Patch { color: Some("#123AbC".into()), ..Default::default() }, 2).unwrap();
            let updated = get(&c, note.id).unwrap().unwrap();
            assert_eq!(updated.color, "#123AbC");
            assert_eq!(updated.content_text, "keep content");
        }
        let note = create(&c, &NewNote { color: Some("#123456"), ..Default::default() }).unwrap();
        let trashed = create(&c, &NewNote { color: Some("pink"), ..Default::default() }).unwrap();
        trash(&c, trashed.id, 3).unwrap();
        for invalid in ["#123", "#12345678", "#GGGGGG", " #123456", "red", "rgb(1,2,3)", "#12\n456", ""] {
            assert!(!is_note_color(invalid));
            assert_eq!(create(&c, &NewNote { color: Some(invalid), ..Default::default() }).unwrap().color, "yellow");
            patch(&c, note.id, &Patch { color: Some(invalid.into()), ..Default::default() }, 4).unwrap();
            assert_eq!(get(&c, note.id).unwrap().unwrap().color, "#123456");
            assert!(set_color_all(&c, invalid, 4).is_err());
        }
        let changed = set_color_all(&c, "#fedCbA", 5).unwrap();
        assert!(changed.contains(&note.id));
        assert!(!changed.contains(&trashed.id));
        assert_eq!(get(&c, note.id).unwrap().unwrap().color, "#fedCbA");
        assert_eq!(get(&c, trashed.id).unwrap().unwrap().color, "pink");
        assert!(COLORS.iter().all(|color| is_note_color(color)));
    }

    #[test]
    fn patch_validates_color() {
        let c = conn();
        let n = create(&c, &NewNote { content_text: "", at: 1, ..Default::default() }).unwrap();
        patch(&c, n.id, &Patch { color: Some("pink".into()), always_on_top: Some(true), title: Some("  장보기  ".into()), ..Default::default() }, 2).unwrap();
        patch(&c, n.id, &Patch { color: Some("<script>".into()), ..Default::default() }, 3).unwrap();
        let n = get(&c, n.id).unwrap().unwrap();
        assert_eq!((n.color.as_str(), n.always_on_top, n.title.as_str()), ("pink", true, "장보기"));
    }

    #[test]
    fn background_survives_content_saves_and_validates() {
        let c = conn();
        let n = create(&c, &NewNote { content_text: "", at: 1, ..Default::default() }).unwrap();
        assert!(n.background().is_none());
        assert_eq!((n.bg_tint, n.bg_blur, n.bg_pos), (DEFAULT_BG_TINT, false, 50));
        let hash = "a".repeat(64);
        let p = Patch { background: Some(hash.clone()), bg_tint: Some(500), bg_blur: Some(true), bg_pos: Some(-3), ..Default::default() };
        patch(&c, n.id, &p, 2).unwrap();
        // Saving the document replaces note_blobs but must not drop the background reference.
        update_content(&c, n.id, &Content { doc: "{}", text: "x", blobs: &[], ..Default::default() }, 3).unwrap();
        let got = get(&c, n.id).unwrap().unwrap();
        assert_eq!(got.background(), Some(Background { hash: hash.clone(), tint: *BG_TINT_RANGE.end() as u8, blur: true, pos: 0 }));
        assert!(got.images.is_empty());
        assert_eq!(background_blobs(&c).unwrap(), [hash.clone()].into());

        patch(&c, n.id, &Patch { background: Some("../evil".into()), ..Default::default() }, 4).unwrap();
        assert_eq!(get(&c, n.id).unwrap().unwrap().bg_hash, Some(hash));
        patch(&c, n.id, &Patch { background: Some(String::new()), ..Default::default() }, 5).unwrap();
        assert!(get(&c, n.id).unwrap().unwrap().bg_hash.is_none());
        assert!(background_blobs(&c).unwrap().is_empty());
    }

    #[test]
    fn background_clarity_full_range_persists_without_clipping() {
        let c = conn();
        let hash = "a".repeat(64);
        let n = create(&c, &NewNote { content_text: "", at: 1, ..Default::default() }).unwrap();
        for tint in [0, 50, 100] {
            let bg = Background { hash: hash.clone(), tint, blur: false, pos: 50 };
            assert_eq!(bg.sanitized(), bg);
            set_background(&c, n.id, Some(&bg)).unwrap();
            assert_eq!(get(&c, n.id).unwrap().unwrap().bg_tint, tint);
            let chosen = random_background(&c, Some(&bg), std::slice::from_ref(&hash)).unwrap().unwrap();
            assert_eq!(chosen.tint, tint);
        }
        for (input, expected) in [(-5, 0), (0, 0), (50, 50), (100, 100), (105, 100)] {
            patch(&c, n.id, &Patch { bg_tint: Some(input), ..Default::default() }, 2).unwrap();
            assert_eq!(get(&c, n.id).unwrap().unwrap().bg_tint, expected);
        }
    }

    #[test]
    fn list_filters_search_and_trash_lifecycle() {
        let c = conn();
        let a = create(&c, &NewNote { content_text: "", at: 1, ..Default::default() }).unwrap();
        let b = create(&c, &NewNote { content_text: "", at: 2, ..Default::default() }).unwrap();
        update_content(&c, a.id, &Content { doc: "{}", text: "장보기 목록 우유", blobs: &[], ..Default::default() }, 3).unwrap();
        update_content(&c, b.id, &Content { doc: "{}", text: "회의 메모", blobs: &[], ..Default::default() }, 4).unwrap();
        set_visible(&c, b.id, false).unwrap();
        let ids = |f, q: Option<&str>| list(&c, f, q, Sort::Updated).unwrap().iter().map(|n| n.id).collect::<Vec<_>>();

        assert_eq!(ids(Filter::All, None), [b.id, a.id]);
        assert_eq!(ids(Filter::Desktop, None), [a.id]);
        assert_eq!(ids(Filter::Hidden, None), [b.id]);
        assert_eq!(ids(Filter::All, Some("장보기 목록")), [a.id]);
        assert_eq!(ids(Filter::All, Some("회의")), [b.id]);
        assert_eq!(ids(Filter::All, Some("우유 장보기")), [a.id]);
        assert!(ids(Filter::All, Some("우유 회의")).is_empty());

        trash(&c, a.id, 10).unwrap();
        assert_eq!(ids(Filter::Trash, None), [a.id]);
        restore(&c, a.id).unwrap();
        assert_eq!(ids(Filter::Hidden, None).len(), 2);
        trash(&c, a.id, 10).unwrap();
        assert_eq!(purge_trash_before(&c, 5).unwrap(), 0);
        assert_eq!(purge_trash_before(&c, 11).unwrap(), 1);
        assert!(purge(&c, b.id).is_err());
        assert!(get(&c, b.id).unwrap().is_some());
        trash(&c, b.id, 12).unwrap();
        purge(&c, b.id).unwrap();
        assert!(get(&c, b.id).unwrap().is_none());
        assert!(purge(&c, b.id).is_err());
    }

    #[test]
    fn purge_rechecks_restored_note_and_keeps_blob_references() {
        let c = conn();
        let n = create(&c, &NewNote::default()).unwrap();
        update_content(&c, n.id, &Content { doc: "{}", text: "kept", blobs: &["image".into()], ..Default::default() }, 1).unwrap();
        trash(&c, n.id, 2).unwrap();
        restore(&c, n.id).unwrap();
        assert!(purge(&c, n.id).is_err());
        assert_eq!(get(&c, n.id).unwrap().unwrap().images, ["image"]);
    }

    #[test]
    fn summary_pages_bound_payload_without_truncating_export_or_search() {
        let c = conn();
        let text = format!("{} searchable-tail", "가".repeat(600));
        let blobs: Vec<String> = (0..5).map(|i| format!("image-{i}")).collect();
        for at in 0..7 {
            let n = create(&c, &NewNote { at, ..Default::default() }).unwrap();
            update_content(&c, n.id, &Content { doc: "large-json", text: &text, markdown: "large-markdown", blobs: &blobs }, at).unwrap();
        }
        let first = page(&c, Filter::All, Some("searchable-tail"), Sort::Updated, 0, 3).unwrap();
        assert_eq!(first.items.len(), 3);
        assert_eq!(first.next_offset, Some(3));
        assert_eq!(first.items[0].content_text.chars().count(), 400);
        assert_eq!(first.items[0].images.len(), 3);
        assert_eq!(first.items[0].image_count, 5);
        let encoded = serde_json::to_value(&first.items[0]).unwrap();
        assert!(encoded.get("doc").is_none());
        assert!(encoded.get("contentMd").is_none());
        let second = page(&c, Filter::All, None, Sort::Updated, 3, 3).unwrap();
        let last = page(&c, Filter::All, None, Sort::Updated, 6, 3).unwrap();
        assert_eq!(last.items.len(), 1);
        assert_eq!(last.next_offset, None);
        let ids: HashSet<i64> = first.items.iter().chain(second.items.iter()).chain(last.items.iter()).map(|n| n.id).collect();
        assert_eq!(ids.len(), 7);
        let export = list(&c, Filter::All, None, Sort::Updated).unwrap();
        assert_eq!(export.len(), 7);
        assert_eq!(export[0].content_text, text);
        assert_eq!(export[0].doc, "large-json");
        assert_eq!(export[0].content_md, "large-markdown");
        assert_eq!(export[0].images.len(), 5);
    }
    #[test]
    fn random_choices_are_persisted_and_single_image_updates_reset_them() {
        let c = conn();
        let note = create(&c, &NewNote { title: "keep", at: 1, ..Default::default() }).unwrap();
        let choices = vec!["a".repeat(64), "b".repeat(64), "c".repeat(64)];
        for at in 2..34 {
            patch(&c, note.id, &Patch { background_choices: Some(choices.clone()), ..Default::default() }, at).unwrap();
            let selected = get(&c, note.id).unwrap().unwrap();
            assert!(choices.contains(selected.bg_hash.as_ref().unwrap()));
            assert_eq!(selected.bg_choices, choices);
            for _ in 0..4 { assert_eq!(get(&c, note.id).unwrap().unwrap().bg_hash, selected.bg_hash); }
            let summary = page(&c, Filter::All, None, Sort::Updated, 0, 50).unwrap();
            assert_eq!(summary.items[0].bg_choices, choices);
            assert_eq!(summary.items[0].bg_hash, selected.bg_hash);
        }
        let original = get(&c, note.id).unwrap().unwrap();
        for invalid in [vec!["../invalid".into()], vec!["a".repeat(64); 65]] {
            assert!(patch(&c, note.id, &Patch { title: Some("must not write".into()), background_choices: Some(invalid), ..Default::default() }, 40).is_err());
            let current = get(&c, note.id).unwrap().unwrap();
            assert_eq!(current.title, "keep");
            assert_eq!(current.bg_hash, original.bg_hash);
        }
        patch(&c, note.id, &Patch { background: Some(choices[1].clone()), ..Default::default() }, 41).unwrap();
        assert_eq!(get(&c, note.id).unwrap().unwrap().bg_choices, vec![choices[1].clone()]);
        patch(&c, note.id, &Patch { background_choices: Some(vec![]), ..Default::default() }, 42).unwrap();
        let cleared = get(&c, note.id).unwrap().unwrap();
        assert!(cleared.bg_hash.is_none() && cleared.bg_choices.is_empty());
        assert!(background_blobs(&c).unwrap().is_empty());
    }

    #[test]
    fn background_references_cover_unselected_candidates_and_fail_closed() {
        let c = conn();
        let choices = vec!["a".repeat(64), "b".repeat(64)];
        let note = create(&c, &NewNote::default()).unwrap();
        let selected = Background { hash: choices[0].clone(), tint: 64, blur: false, pos: 50 };
        set_background_with_choices(&c, note.id, Some(&selected), &choices).unwrap();
        trash(&c, note.id, 1).unwrap();
        assert_eq!(background_blobs(&c).unwrap(), choices.into_iter().collect());
        c.execute("UPDATE notes SET bg_choices='broken'", []).unwrap();
        assert!(background_blobs(&c).is_err());
        assert!(get(&c, note.id).is_err());
        let legacy = Connection::open_in_memory().unwrap();
        legacy.execute_batch("CREATE TABLE notes(bg_hash TEXT);").unwrap();
        legacy.execute("INSERT INTO notes VALUES (?1)", [&selected.hash]).unwrap();
        assert_eq!(background_blobs(&legacy).unwrap(), [selected.hash].into());
    }

    #[test]
    fn save_revision_updates_note_in_one_statement_and_keeps_fts_and_guards_equivalent() {
        let mut c = conn();
        c.execute_batch(
            "CREATE TABLE note_updates (n INTEGER NOT NULL);
             INSERT INTO note_updates VALUES (0);
             CREATE TRIGGER count_note_updates AFTER UPDATE OF title, content_text ON notes
             BEGIN UPDATE note_updates SET n = n + 1; END;",
        ).unwrap();
        let note = create(&c, &NewNote { title: "원래 제목", at: 1, ..Default::default() }).unwrap();
        let hash = "c".repeat(64);
        let doc = serde_json::json!({
            "type": "doc",
            "content": [
                { "type": "paragraph", "content": [{ "type": "text", "text": "합성 동기화 본문" }] },
                { "type": "image", "attrs": { "src": format!("http://mmblob.localhost/orig/{hash}") } }
            ]
        }).to_string();
        let blobs = vec![hash.clone()];
        let content = Content { doc: &doc, text: "합성 동기화 본문", markdown: "합성 동기화 본문", blobs: &blobs };

        save_revision(&mut c, note.id, Some("  새 제목  "), &content, 50).unwrap();
        let updates: i64 = c.query_row("SELECT n FROM note_updates", [], |r| r.get(0)).unwrap();
        assert_eq!(updates, 1, "title and content must commit in a single UPDATE so FTS runs once");
        let saved = get(&c, note.id).unwrap().unwrap();
        assert_eq!((saved.title.as_str(), saved.content_text.as_str(), saved.updated_at), ("새 제목", "합성 동기화 본문", 50));
        assert_eq!(saved.images, vec![hash]);
        assert_eq!(c.query_row("SELECT count(*) FROM notes_fts WHERE notes_fts MATCH '\"새 제목\"'", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
        assert_eq!(c.query_row("SELECT count(*) FROM notes_fts WHERE notes_fts MATCH '\"합성 동기화\"'", [], |r| r.get::<_, i64>(0)).unwrap(), 1);

        // Omitting title preserves the stored title.
        let empty = Content { doc: EMPTY_DOC, text: "수정됨", markdown: "수정됨", blobs: &[] };
        save_revision(&mut c, note.id, None, &empty, 60).unwrap();
        let kept = get(&c, note.id).unwrap().unwrap();
        assert_eq!((kept.title.as_str(), kept.content_text.as_str(), kept.updated_at), ("새 제목", "수정됨", 60));
        assert!(kept.images.is_empty());

        // Trashed and nonexistent notes are rejected identically without mutating rows.
        trash(&c, note.id, 70).unwrap();
        assert!(save_revision(&mut c, note.id, Some("거부"), &empty, 80).is_err());
        assert!(save_revision(&mut c, note.id + 999, Some("거부"), &empty, 80).is_err());
        c.execute("INSERT INTO notes_fts(notes_fts, rank) VALUES ('integrity-check', 1)", []).unwrap();
    }
}
