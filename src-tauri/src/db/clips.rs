use std::collections::HashSet;

use r2d2_sqlite::rusqlite::{Connection, OptionalExtension, Row, ToSql, params, params_from_iter};
use serde::{Deserialize, Serialize};

use crate::clipboard::classify::Kind;
use crate::error::AppResult;

#[derive(Debug, Default)]
pub struct NewClip<'a> {
    pub kind: Option<Kind>,
    pub text: Option<&'a str>,
    /// CF_HTML fragment for rich re-paste (PRD F2-3); text clips only.
    pub html: Option<&'a str>,
    pub blob_hash: Option<&'a str>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub is_capture: bool,
    pub origin_url: Option<&'a str>,
    pub origin_path: Option<&'a str>,
    pub byte_size: i64,
    pub hash: &'a str,
    pub source_exe: Option<&'a str>,
    pub source_title: Option<&'a str>,
    pub at: i64,
}

pub struct Upserted {
    pub id: i64,
    pub inserted: bool,
    /// A newly captured image needs OCR; an unchanged duplicate retains its text.
    pub image_changed: bool,
}

/// Inserts a clip, or refreshes the existing row with the same content hash in place (PRD F2-5):
/// `last_used_at` extends retention, but `created_at` — the display order — is untouched.
/// The payload and HTML of the latest copy win; a plain recopy drops old formatting.
pub fn upsert(conn: &Connection, c: &NewClip) -> AppResult<Upserted> {
    upsert_payload(conn, c, true)
}

/// An archive is not a new capture: retain an existing clip's current payload,
/// including its matching HTML. New clips still receive the archive payload.
pub(crate) fn upsert_imported(conn: &Connection, c: &NewClip) -> AppResult<Upserted> {
    upsert_payload(conn, c, false)
}

fn upsert_payload(conn: &Connection, c: &NewClip, refresh_payload: bool) -> AppResult<Upserted> {
    // The metadata bump and a changed payload are one capture, including callers
    // outside the import transaction.
    let own_tx = if conn.is_autocommit() { Some(conn.unchecked_transaction()?) } else { None };
    let kind = c.kind.unwrap_or(Kind::Text).as_str();
    let (id, copy_count, previous_blob): (i64, i64, Option<String>) = conn.query_row(
        "INSERT INTO clips (kind, text, blob_hash, width, height, is_capture, origin_url, origin_path,
                            byte_size, hash, source_exe, source_title, created_at, last_used_at, html)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?13, ?14)
         ON CONFLICT(hash) DO UPDATE SET
           last_used_at = excluded.last_used_at,
           copy_count   = copy_count + 1,
           source_exe   = excluded.source_exe,
           source_title = excluded.source_title,
           is_capture   = max(is_capture, excluded.is_capture),
           origin_url   = coalesce(excluded.origin_url, origin_url),
           origin_path  = coalesce(excluded.origin_path, origin_path),
           html         = CASE WHEN ?15 THEN excluded.html ELSE html END
         RETURNING id, copy_count, blob_hash",
        params![
            kind, c.text, c.blob_hash, c.width, c.height, c.is_capture, c.origin_url, c.origin_path,
            c.byte_size, c.hash, c.source_exe, c.source_title, c.at, c.html, refresh_payload
        ],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    if refresh_payload && copy_count > 1 {
        // File identity is its path list, and text identity ignores surrounding
        // whitespace. Either payload can change without changing its dedupe hash.
        // Avoid UPDATE OF text when nothing changed: its FTS trigger would
        // otherwise re-index a large identical text on every recopy.
        conn.execute(
            "UPDATE clips SET kind = ?2, text = ?3, blob_hash = ?4, width = ?5, height = ?6, byte_size = ?7,
               ocr_text = CASE WHEN blob_hash IS NOT ?4 THEN NULL ELSE ocr_text END
             WHERE id = ?1 AND (kind IS NOT ?2 OR text IS NOT ?3 OR blob_hash IS NOT ?4
               OR width IS NOT ?5 OR height IS NOT ?6 OR byte_size IS NOT ?7)",
            params![id, kind, c.text, c.blob_hash, c.width, c.height, c.byte_size],
        )?;
    }
    if let Some(tx) = own_tx { tx.commit()?; }
    let inserted = copy_count == 1;
    let image_changed = c.blob_hash.is_some()
        && (inserted || (refresh_payload && previous_blob.as_deref() != c.blob_hash));
    Ok(Upserted { id, inserted, image_changed })
}

/// Deletes unpinned clips older than `retention_days` (0 = keep forever), then the oldest
/// unpinned clips beyond `max_items` (0 = unlimited). Returns deleted ids (PRD F7-1).
pub fn prune(conn: &Connection, now: i64, retention_days: u32, max_items: u32) -> AppResult<Vec<i64>> {
    let mut ids = Vec::new();
    if retention_days > 0 {
        let cutoff = now - i64::from(retention_days) * 86_400_000;
        let mut stmt = conn.prepare("DELETE FROM clips WHERE pinned = 0 AND last_used_at < ?1 RETURNING id")?;
        ids.extend(stmt.query_map([cutoff], |r| r.get::<_, i64>(0))?.collect::<Result<Vec<_>, _>>()?);
    }
    if max_items > 0 {
        let mut stmt = conn.prepare(
            "DELETE FROM clips WHERE id IN (
               SELECT id FROM clips WHERE pinned = 0 ORDER BY last_used_at DESC LIMIT -1 OFFSET ?1
             ) RETURNING id",
        )?;
        ids.extend(stmt.query_map([max_items], |r| r.get::<_, i64>(0))?.collect::<Result<Vec<_>, _>>()?);
    }
    Ok(ids)
}

/// Every blob hash still referenced by a clip or a note (PRD F7-2).
pub fn referenced_blobs(conn: &Connection) -> AppResult<HashSet<String>> {
    let mut stmt = conn.prepare(
        "SELECT blob_hash FROM clips WHERE blob_hash IS NOT NULL
         UNION SELECT blob_hash FROM note_blobs",
    )?;
    let set = stmt.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<HashSet<_>, _>>()?;
    Ok(set)
}

/// List row sent to the flyout. `preview` is truncated; full text stays in Rust.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Clip {
    pub id: i64,
    pub kind: String,
    pub preview: Option<String>,
    pub blob_hash: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub is_capture: bool,
    pub origin_url: Option<String>,
    pub source_exe: Option<String>,
    pub source_title: Option<String>,
    pub pinned: bool,
    pub copy_count: i64,
    pub use_count: i64,
    pub byte_size: i64,
    pub created_at: i64,
    pub last_used_at: i64,
    /// Formatting (CF_HTML) is stored, so "paste as plain text" makes a difference.
    pub has_html: bool,
    /// Tag IDs assigned to this clip in tag display order.
    #[serde(default)]
    pub tag_ids: Vec<i64>,
}

const CLIP_COLUMNS: &str = "id, kind, substr(text, 1, 400), blob_hash, width, height, is_capture, origin_url,
    source_exe, source_title, pinned, copy_count, use_count, byte_size, created_at, last_used_at, html IS NOT NULL";

fn clip_from_row(r: &Row) -> Result<Clip, r2d2_sqlite::rusqlite::Error> {
    Ok(Clip {
        id: r.get(0)?,
        kind: r.get(1)?,
        preview: r.get(2)?,
        blob_hash: r.get(3)?,
        width: r.get(4)?,
        height: r.get(5)?,
        is_capture: r.get(6)?,
        origin_url: r.get(7)?,
        source_exe: r.get(8)?,
        source_title: r.get(9)?,
        pinned: r.get(10)?,
        copy_count: r.get(11)?,
        use_count: r.get(12)?,
        byte_size: r.get(13)?,
        created_at: r.get(14)?,
        last_used_at: r.get(15)?,
        has_html: r.get(16)?,
        tag_ids: Vec::new(),
    })
}

/// Flyout tabs (PRD F3-4).
#[derive(Debug, Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Tab {
    #[default]
    All,
    /// Accepted by older renderers; current UI uses `pinnedOnly` with each kind tab.
    Pinned,
    Text,
    Image,
    Link,
    Code,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListQuery {
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub tab: Tab,
    /// Independent of the kind tab and combined with search before pagination.
    #[serde(default)]
    pub pinned_only: bool,
    /// Filter to clips matching any of these tag IDs (ignored when `untagged_only` is true).
    #[serde(default)]
    pub tag_ids: Vec<i64>,
    /// Filter to clips that have no tags assigned.
    #[serde(default)]
    pub untagged_only: bool,
    #[serde(default)]
    pub offset: u32,
    pub limit: u32,
}

pub(crate) fn like_pattern(q: &str) -> String {
    let escaped = q.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_");
    format!("%{escaped}%")
}

/// Builds a search condition: the query is split on whitespace and every token must match
/// (AND). Tokens of 3+ characters go through the FTS5 trigram index `fts_table`; shorter ones
/// (which trigram cannot match) fall back to LIKE over `fts_cols`. `extra_cols` are not indexed
/// and are always LIKE-searched, OR'd with the token's main match. Uses positional `?` params.
pub(crate) fn search_condition(
    query: &str,
    fts_table: &str,
    fts_cols: &[&str],
    extra_cols: &[&str],
    args: &mut Vec<Box<dyn ToSql>>,
) -> Option<String> {
    let mut parts = Vec::new();
    for token in query.split_whitespace() {
        let mut ors = Vec::new();
        if token.chars().count() >= 3 {
            ors.push(format!("id IN (SELECT rowid FROM {fts_table} WHERE {fts_table} MATCH ?)"));
            args.push(Box::new(format!("\"{}\"", token.replace('"', "\"\""))));
        } else {
            for col in fts_cols {
                ors.push(format!("{col} LIKE ? ESCAPE '\\'"));
                args.push(Box::new(like_pattern(token)));
            }
        }
        for col in extra_cols {
            ors.push(format!("{col} LIKE ? ESCAPE '\\'"));
            args.push(Box::new(like_pattern(token)));
        }
        parts.push(format!("({})", ors.join(" OR ")));
    }
    if parts.is_empty() { None } else { Some(parts.join(" AND ")) }
}

/// Clip-only long-token metadata checks use a narrow id/metadata covering index.
/// The generic search_condition remains unchanged for notes and short tokens.
fn clip_search_condition(query: &str, args: &mut Vec<Box<dyn ToSql>>) -> Option<String> {
    let mut parts = Vec::new();
    for token in query.split_whitespace() {
        if token.chars().count() >= 3 {
            args.push(Box::new(format!("\"{}\"", token.replace('"', "\"\""))));
            for _ in 0..3 { args.push(Box::new(like_pattern(token))); }
            parts.push(
                r"(id IN (SELECT rowid FROM clips_fts WHERE clips_fts MATCH ?) OR EXISTS (
                   SELECT 1 FROM clips AS meta INDEXED BY clips_source_metadata
                   WHERE meta.id = clips.id AND (meta.source_title LIKE ? ESCAPE '\'
                     OR meta.source_exe LIKE ? ESCAPE '\' OR meta.origin_url LIKE ? ESCAPE '\')
                 ))".to_owned(),
            );
        } else if let Some(condition) = search_condition(
            token, "clips_fts", &["text", "ocr_text"], &["source_title", "source_exe", "origin_url"], args,
        ) {
            parts.push(condition);
        }
    }
    if parts.is_empty() { None } else { Some(parts.join(" AND ")) }
}

/// Lists clips for the flyout by most recent use, regardless of pin state.
/// Search tokens are AND'ed (see [`search_condition`]); source app/title and origin URL match too.
pub fn list(conn: &Connection, q: &ListQuery) -> AppResult<Vec<Clip>> {
    let mut wheres: Vec<String> = Vec::new();
    let mut args: Vec<Box<dyn ToSql>> = Vec::new();

    match q.tab {
        Tab::All | Tab::Pinned => {}
        Tab::Text => wheres.push("kind IN ('text', 'email', 'color', 'code')".into()),
        Tab::Image => wheres.push("(kind = 'image' OR (kind = 'files' AND blob_hash IS NOT NULL))".into()),
        Tab::Link => wheres.push("kind = 'link'".into()),
        Tab::Code => wheres.push("kind = 'code'".into()),
    }
    if q.pinned_only || q.tab == Tab::Pinned { wheres.push("pinned = 1".into()); }
    if q.untagged_only {
        wheres.push("NOT EXISTS (SELECT 1 FROM clip_tags ct WHERE ct.clip_id = clips.id)".into());
    } else if !q.tag_ids.is_empty() {
        let placeholders = vec!["?"; q.tag_ids.len()].join(", ");
        wheres.push(format!(
            "EXISTS (SELECT 1 FROM clip_tags ct WHERE ct.clip_id = clips.id AND ct.tag_id IN ({placeholders}))"
        ));
        for &tag_id in &q.tag_ids {
            args.push(Box::new(tag_id));
        }
    }

    let search = q.query.as_deref().and_then(|query| clip_search_condition(query, &mut args));
    if let Some(cond) = search {
        wheres.push(cond);
    }

    let where_sql = if wheres.is_empty() { String::new() } else { format!("WHERE {}", wheres.join(" AND ")) };
    // clips_recent matches the complete display order, so sparse searches need only one scan.
    // First-capture order: recopying or using an existing clip never moves it.
    let sql = format!(
        "SELECT {CLIP_COLUMNS} FROM clips {where_sql}
         ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?"
    );
    args.push(Box::new(q.limit.clamp(1, 1000)));
    args.push(Box::new(q.offset));

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params_from_iter(args.iter().map(|a| a.as_ref())), clip_from_row)?;
    let mut clips = rows.collect::<Result<Vec<_>, _>>()?;
    if !clips.is_empty() {
        let ids: Vec<i64> = clips.iter().map(|c| c.id).collect();
        let mut tag_map = crate::db::tags::clip_tag_ids_map(conn, &ids)?;
        for clip in &mut clips {
            if let Some(tags) = tag_map.remove(&clip.id) {
                clip.tag_ids = tags;
            }
        }
    }
    Ok(clips)
}

pub fn get(conn: &Connection, id: i64) -> AppResult<Option<Clip>> {
    let sql = format!("SELECT {CLIP_COLUMNS} FROM clips WHERE id = ?1");
    let Some(mut clip) = conn.query_row(&sql, [id], clip_from_row).optional()? else {
        return Ok(None);
    };
    let mut tag_map = crate::db::tags::clip_tag_ids_map(conn, &[clip.id])?;
    if let Some(tags) = tag_map.remove(&clip.id) {
        clip.tag_ids = tags;
    }
    Ok(Some(clip))
}

/// Full clip payload for the detail / preview dialog, including untruncated text and OCR text.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipDetail {
    pub clip: Clip,
    pub full_text: Option<String>,
    pub ocr_text: Option<String>,
}

pub fn detail(conn: &Connection, id: i64) -> AppResult<Option<ClipDetail>> {
    let Some(clip) = get(conn, id)? else { return Ok(None) };
    let (full_text, ocr_text): (Option<String>, Option<String>) = conn.query_row(
        "SELECT text, ocr_text FROM clips WHERE id = ?1",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    Ok(Some(ClipDetail { clip, full_text, ocr_text }))
}

pub fn count(conn: &Connection) -> AppResult<i64> {
    Ok(conn.query_row("SELECT count(*) FROM clips", [], |r| r.get(0))?)
}

/// Everything needed to put a clip back on the clipboard.
pub struct ClipContent {
    pub kind: String,
    pub text: Option<String>,
    pub blob_hash: Option<String>,
    /// CF_HTML fragment written next to the text unless pasting as plain text.
    pub html: Option<String>,
}

pub fn content(conn: &Connection, id: i64) -> AppResult<Option<ClipContent>> {
    Ok(conn
        .query_row("SELECT kind, text, blob_hash, html FROM clips WHERE id = ?1", [id], |r| {
            Ok(ClipContent { kind: r.get(0)?, text: r.get(1)?, blob_hash: r.get(2)?, html: r.get(3)? })
        })
        .optional()?)
}

pub fn mark_used(conn: &Connection, id: i64, at: i64) -> AppResult<()> {
    conn.execute("UPDATE clips SET use_count = use_count + 1, last_used_at = ?2 WHERE id = ?1", params![id, at])?;
    Ok(())
}

pub fn set_pinned(conn: &Connection, id: i64, pinned: bool) -> AppResult<()> {
    conn.execute("UPDATE clips SET pinned = ?2 WHERE id = ?1", params![id, pinned])?;
    Ok(())
}

pub fn delete(conn: &Connection, ids: &[i64]) -> AppResult<usize> {
    let tx = conn.unchecked_transaction()?;
    let mut stmt = conn.prepare("DELETE FROM clips WHERE id = ?1")?;
    let mut n = 0;
    for id in ids {
        n += stmt.execute([id])?;
    }
    drop(stmt);
    tx.commit()?;
    Ok(n)
}

pub fn set_pinned_many(conn: &Connection, ids: &[i64], pinned: bool) -> AppResult<()> {
    let tx = conn.unchecked_transaction()?;
    for &id in ids { set_pinned(&tx, id, pinned)?; }
    tx.commit()?;
    Ok(())
}

/// Reads distinct normalized `source_exe` values from recent clips in display order
/// (`created_at DESC, id DESC`, matching `clips::list` and `clips_recent`) without touching
/// clip bodies, titles, or modifying rows.
pub fn recent_source_exes(
    conn: &Connection,
    limit: usize,
    scan_limit: usize,
    mut normalize: impl FnMut(&str) -> Option<String>,
) -> AppResult<Vec<String>> {
    if limit == 0 || scan_limit == 0 {
        return Ok(Vec::new());
    }
    let mut stmt = conn.prepare(
        "SELECT source_exe FROM clips
         WHERE source_exe IS NOT NULL AND source_exe != ''
         ORDER BY created_at DESC, id DESC
         LIMIT ?1",
    )?;
    let mut rows = stmt.query([scan_limit as i64])?;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        let raw: String = row.get(0)?;
        let Some(exe) = normalize(&raw) else { continue };
        if seen.insert(crate::exclusions::exe_key(&exe)) {
            out.push(exe);
            if out.len() >= limit {
                break;
            }
        }
    }
    Ok(out)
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

    fn text_clip<'a>(hash: &'a str, at: i64) -> NewClip<'a> {
        NewClip { kind: Some(Kind::Text), text: Some(hash), byte_size: 1, hash, at, ..Default::default() }
    }

    #[test]
    fn clearing_history_compacts_the_index_and_leaves_no_matches() {
        let c = conn();
        for (i, word) in ["secret-token-1", "secret-token-2", "keep"].iter().enumerate() {
            upsert(&c, &text_clip(word, i as i64)).unwrap();
        }
        c.execute("DELETE FROM clips", []).unwrap();
        // The statements "clear all history" runs afterwards (PRD-0.2 E-05).
        c.execute("INSERT INTO clips_fts(clips_fts) VALUES('optimize')", []).unwrap();
        let _ = c.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()));
        let hits: i64 = c.query_row("SELECT count(*) FROM clips_fts WHERE clips_fts MATCH 'secret'", [], |r| r.get(0)).unwrap();
        assert_eq!(hits, 0);
        let secure: i64 = c.query_row("PRAGMA secure_delete", [], |r| r.get(0)).unwrap();
        assert!(secure >= 0);
    }

    #[test]
    fn search_preserves_old_matches_pins_and_tied_page_boundaries() {
        let c = conn();
        let total = 2_102i64;
        let tx = c.unchecked_transaction().unwrap();
        for id in 1..=total {
            let text = format!("sharedtoken item {id} {}", if id <= 3 { "archiveneedle" } else { "" });
            let inserted = upsert(&tx, &NewClip {
                kind: Some(Kind::Text), text: Some(&text), byte_size: 1, hash: &text,
                at: if id == 1 { 0 } else { 42 }, ..Default::default()
            }).unwrap();
            assert_eq!(inserted.id, id);
        }
        tx.commit().unwrap();
        set_pinned(&c, 1, true).unwrap();
        let ids = |q: ListQuery| list(&c, &q).unwrap().into_iter().map(|clip| clip.id).collect::<Vec<_>>();
        let query = |text: &str| ListQuery { query: Some(text.into()), limit: 51, ..Default::default() };
        // The archived unpinned matches are older than the former 2,000-row first pass.
        assert_eq!(ids(query("archiveneedle")), [3, 2, 1]);
        assert_eq!(ids(ListQuery { offset: 1, limit: 1, ..query("archiveneedle") }), [2]);
        assert_eq!(ids(ListQuery { tab: Tab::Text, pinned_only: true, ..query("archiveneedle") }), [1]);
        assert!(ids(query("absentneedle")).is_empty());

        let ordered: Vec<i64> = (1..=total).rev().collect();
        for offset in [0, 1, 1_999, 2_000, 2_102] {
            let end = (offset as usize + 51).min(ordered.len());
            assert_eq!(ids(ListQuery { offset, ..query("sharedtoken") }), ordered[offset as usize..end], "offset {offset}");
        }
        for (limit, expected_len) in [(0, 1), (1, 1), (1_000, 1_000), (1_001, 1_000), (u32::MAX, 1_000)] {
            assert_eq!(ids(ListQuery { limit, ..query("sharedtoken") }), ordered[..expected_len], "limit {limit}");
        }
        assert!(ids(ListQuery { offset: u32::MAX, ..query("sharedtoken") }).is_empty());
        for text in [None, Some(""), Some(" \t\n")] {
            assert_eq!(ids(ListQuery { query: text.map(Into::into), limit: 3, ..Default::default() }), ordered[..3]);
        }
    }

    #[test]
    fn search_combines_columns_and_matches_literal_punctuation() {
        let c = conn();
        let first = upsert(&c, &NewClip {
            text: Some("textneedle 斑猫雪 literal%tail literal_tail literal\\tail quote\"tail"),
            source_title: Some("titleneedle"), source_exe: Some("exeneedle"), origin_url: Some("urlneedle"),
            ..text_clip("literal-fixture", 1)
        }).unwrap().id;
        let decoy = upsert(&c, &NewClip {
            text: Some("textneedle 斑猫雪 literalXtail"), ..text_clip("literal-decoy", 2)
        }).unwrap().id;
        c.execute("UPDATE clips SET ocr_text = 'ocrneedle' WHERE id = ?1", [first]).unwrap();
        let ids = |text: &str| list(&c, &ListQuery { query: Some(text.into()), limit: 51, ..Default::default() })
            .unwrap().into_iter().map(|clip| clip.id).collect::<Vec<_>>();
        assert_eq!(ids("textneedle ocrneedle titleneedle exeneedle urlneedle"), [first]);
        for text in ["literal%tail", "literal_tail", "literal\\tail", "quote\"tail"] {
            assert_eq!(ids(text), [first], "literal {text}");
        }
        for text in ["斑", "斑猫", "斑猫雪"] {
            assert_eq!(ids(text), [decoy, first], "short/FTS boundary {text}");
        }
        assert!(ids("斑猫 absentneedle").is_empty());
    }

    fn metadata_fixture() -> Connection {
        let c = conn();
        c.execute_batch(
            "INSERT INTO clips(id,kind,text,ocr_text,source_title,source_exe,origin_url,pinned,hash,byte_size,created_at,last_used_at)
             VALUES (1,'text',NULL,NULL,NULL,NULL,NULL,0,'m1',1,100,100),
                    (2,'text',NULL,NULL,'metadata-only needle',NULL,NULL,1,'m2',1,100,100),
                    (3,'text','needle',NULL,NULL,NULL,NULL,0,'m3',1,100,100),
                    (4,'text',NULL,'needle',NULL,NULL,NULL,0,'m4',1,100,100),
                    (5,'files','needle',NULL,'needle','needle','needle',0,'m5',1,100,100),
                    (6,'text','alpha',NULL,'beta',NULL,NULL,0,'m6',1,100,100),
                    (7,'text',NULL,NULL,'literal%tail literal_tail literal\\tail quote\"tail 斑猫雪',NULL,NULL,0,'m7',1,100,100),
                    (8,'text','',NULL,'','',NULL,0,'m8',1,100,100);
             UPDATE clips SET html='<b>needle</b>',blob_hash='fixture-blob',width=12,height=34,
                 is_capture=1,copy_count=4,use_count=5,byte_size=6 WHERE id=5;",
        ).unwrap();
        c
    }

    #[test]
    fn metadata_index_preserves_full_responses_nulls_duplicates_and_pages() {
        let c = metadata_fixture();
        let run = |query: &str, tab, pinned_only, limit, offset, expected: &[i64]| {
            let q = ListQuery { query: Some(query.into()), tab, pinned_only, limit, offset, ..Default::default() };
            let actual = list(&c, &q).unwrap();
            assert_eq!(actual.iter().map(|clip| clip.id).collect::<Vec<_>>(), expected, "{q:?}");
            // Preserve the pre-index predicate as an independent full-response oracle.
            let mut args: Vec<Box<dyn ToSql>> = Vec::new();
            let condition = search_condition(query, "clips_fts", &["text", "ocr_text"],
                &["source_title", "source_exe", "origin_url"], &mut args).unwrap_or_else(|| "1".into());
            let kind = match tab {
                Tab::All | Tab::Pinned => "1",
                Tab::Text => "kind IN ('text','email','color','code')",
                Tab::Image => "(kind='image' OR (kind='files' AND blob_hash IS NOT NULL))",
                Tab::Link => "kind='link'",
                Tab::Code => "kind='code'",
            };
            let pinned = if pinned_only || tab == Tab::Pinned { "pinned=1" } else { "1" };
            let sql = format!("SELECT {CLIP_COLUMNS} FROM clips WHERE ({condition}) AND {kind} AND {pinned}
                ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?");
            args.push(Box::new(limit.clamp(1,1000))); args.push(Box::new(offset));
            let original = c.prepare(&sql).unwrap().query_map(
                params_from_iter(args.iter().map(|arg| arg.as_ref())), clip_from_row,
            ).unwrap().collect::<Result<Vec<_>, _>>().unwrap();
            assert_eq!(serde_json::to_value(actual).unwrap(), serde_json::to_value(original).unwrap());
        };
        for query in ["needle", "ne"] { run(query, Tab::All, false, 51, 0, &[5,4,3,2]); }
        run("metadata-only", Tab::All, false, 51, 0, &[2]);
        run("alpha beta", Tab::All, false, 51, 0, &[6]);
        run("alpha\u{00a0}beta", Tab::All, false, 51, 0, &[6]);
        run("alpha\u{001c}beta", Tab::All, false, 51, 0, &[]);
        run("needle", Tab::Text, false, 51, 0, &[4,3,2]);
        run("needle", Tab::Image, false, 51, 0, &[5]);
        run("needle", Tab::Pinned, true, 51, 0, &[2]);
        run("needle", Tab::Code, false, 51, 0, &[]);
        run("needle", Tab::All, false, 2, 1, &[4,3]);
        run("needle", Tab::All, false, 0, 0, &[5]);
        run("needle", Tab::All, false, 1001, 0, &[5,4,3,2]);
        run("needle", Tab::All, false, 51, u32::MAX, &[]);
        run(" \t\n", Tab::All, false, 51, 0, &[8,7,6,5,4,3,2,1]);
        for query in ["%", "_", "\\", "literal%tail", "literal_tail", "literal\\tail", "quote\"tail", "斑", "斑猫", "斑猫雪"] {
            run(query, Tab::All, false, 51, 0, &[7]);
        }
    }

    #[test]
    fn metadata_index_tracks_updates_ocr_deletion_and_last_used_order() {
        let c = metadata_fixture();
        let ids = |query: &str| list(&c, &ListQuery { query: Some(query.into()), limit:51, ..Default::default() })
            .unwrap().into_iter().map(|clip| clip.id).collect::<Vec<_>>();
        c.execute("UPDATE clips SET source_title=NULL,source_exe='',origin_url=NULL WHERE id=2", []).unwrap();
        assert_eq!(ids("needle"), [5,4,3]);
        c.execute("UPDATE clips SET source_title='freshmetadata' WHERE id=2", []).unwrap();
        assert_eq!(ids("freshmetadata"), [2]);
        c.execute("UPDATE clips SET ocr_text='freshocr' WHERE id=4", []).unwrap();
        assert_eq!(ids("needle"), [5,3]);
        assert_eq!(ids("freshocr"), [4]);
        mark_used(&c, 3, 200).unwrap();
        assert_eq!(ids("needle"), [5,3], "using a clip does not move it");
        assert_eq!(delete(&c, &[5]).unwrap(), 1);
        assert_eq!(ids("needle"), [3]);
        c.execute("INSERT INTO clips_fts(clips_fts,rank) VALUES('integrity-check',1)", []).unwrap();
        assert_eq!(c.query_row("PRAGMA integrity_check", [], |r| r.get::<_,String>(0)).unwrap(), "ok");
    }

    #[test]
    fn upsert_dedupes_and_bumps() {
        let c = conn();
        let a = upsert(&c, &text_clip("a", 10)).unwrap();
        assert!(a.inserted);
        let again = upsert(&c, &NewClip { source_exe: Some("chrome.exe"), ..text_clip("a", 20) }).unwrap();
        assert!(!again.inserted);
        assert_eq!(a.id, again.id);
        let (count, last, src): (i64, i64, String) = c
            .query_row("SELECT copy_count, last_used_at, source_exe FROM clips WHERE id = ?1", [a.id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .unwrap();
        assert_eq!((count, last, src.as_str()), (2, 20, "chrome.exe"));
    }

    #[test]
    fn html_follows_latest_copy() {
        let c = conn();
        let rich = NewClip { html: Some("<b>a</b>"), ..text_clip("a", 1) };
        let id = upsert(&c, &rich).unwrap().id;
        assert_eq!(content(&c, id).unwrap().unwrap().html.as_deref(), Some("<b>a</b>"));
        assert!(get(&c, id).unwrap().unwrap().has_html);
        upsert(&c, &text_clip("a", 2)).unwrap();
        assert_eq!(content(&c, id).unwrap().unwrap().html, None);
        assert!(!get(&c, id).unwrap().unwrap().has_html);
    }

    #[test]
    fn recopying_a_changed_file_refreshes_payload_and_keeps_history_identity() {
        let c = conn();
        let first_hash = "a".repeat(64);
        let second_hash = "b".repeat(64);
        let file = NewClip {
            kind: Some(Kind::Files), text: Some("fixture.png"), blob_hash: Some(&first_hash),
            width: Some(20), height: Some(10), byte_size: 200, hash: "f:fixture", at: 10,
            ..Default::default()
        };
        let first = upsert(&c, &file).unwrap();
        set_pinned(&c, first.id, true).unwrap();
        mark_used(&c, first.id, 15).unwrap();
        let next = NewClip {
            blob_hash: Some(&second_hash), width: Some(80), height: Some(40), byte_size: 800, at: 20,
            ..file
        };
        let again = upsert(&c, &next).unwrap();
        assert_eq!(again.id, first.id);
        assert!(!again.inserted);
        let clip = get(&c, first.id).unwrap().unwrap();
        assert_eq!(clip.blob_hash.as_deref(), Some(second_hash.as_str()));
        assert_eq!((clip.width, clip.height, clip.byte_size), (Some(80), Some(40), 800));
        assert_eq!((clip.created_at, clip.last_used_at, clip.copy_count, clip.use_count), (10, 20, 2, 1));
        assert!(clip.pinned);
        // If that path no longer has a readable image, remove the stale image card
        // metadata instead of showing an unrelated previously captured picture.
        upsert(&c, &NewClip { blob_hash: None, width: None, height: None, byte_size: 0, at: 30, ..next }).unwrap();
        let clip = get(&c, first.id).unwrap().unwrap();
        assert_eq!((clip.blob_hash, clip.width, clip.height, clip.byte_size), (None, None, None, 0));
        assert!(clip.pinned);
        assert_eq!(count(&c).unwrap(), 1);
    }

    #[test]
    fn duplicate_text_uses_latest_whitespace_without_reindexing_unchanged_payloads() {
        let c = conn();
        c.execute_batch(
            "CREATE TABLE payload_updates (n INTEGER NOT NULL);
             INSERT INTO payload_updates VALUES (0);
             CREATE TRIGGER count_payload_updates AFTER UPDATE OF text ON clips
             BEGIN UPDATE payload_updates SET n = n + 1; END;",
        ).unwrap();
        let before = "  fixture needle \n";
        let after = "fixture needle\n";
        let hash = format!("t:{}", crate::clipboard::content_hash(before.trim()));
        assert_eq!(hash, format!("t:{}", crate::clipboard::content_hash(after.trim())));
        let first = NewClip {
            kind: Some(Kind::Text), text: Some(before), html: Some("<b>fixture needle</b>"),
            byte_size: before.len() as i64, hash: &hash, at: 10, ..Default::default()
        };
        let id = upsert(&c, &first).unwrap().id;
        upsert(&c, &first).unwrap();
        let updates = || c.query_row("SELECT n FROM payload_updates", [], |r| r.get::<_, i64>(0)).unwrap();
        assert_eq!(updates(), 0, "identical text must not trigger FTS rebuilding");
        let latest = NewClip {
            text: Some(after), html: Some("<i>fixture needle</i>"), byte_size: after.len() as i64, at: 20, ..first
        };
        assert_eq!(upsert(&c, &latest).unwrap().id, id);
        let saved = content(&c, id).unwrap().unwrap();
        assert_eq!(saved.text.as_deref(), Some(after));
        assert_eq!(saved.html.as_deref(), latest.html);
        assert_eq!(get(&c, id).unwrap().unwrap().byte_size, after.len() as i64);
        assert_eq!(updates(), 1);
        c.execute("INSERT INTO clips_fts(clips_fts, rank) VALUES ('integrity-check', 1)", []).unwrap();
        c.execute_batch(
            "CREATE TRIGGER reject_payload BEFORE UPDATE OF text ON clips
             BEGIN SELECT RAISE(ABORT, 'synthetic payload failure'); END;",
        ).unwrap();
        assert!(upsert(&c, &NewClip { text: Some(" fixture needle"), html: None, at: 30, ..latest }).is_err());
        let saved = content(&c, id).unwrap().unwrap();
        assert_eq!(saved.text.as_deref(), Some(after));
        assert_eq!(saved.html.as_deref(), Some("<i>fixture needle</i>"));
        let clip = get(&c, id).unwrap().unwrap();
        assert_eq!((clip.copy_count, clip.last_used_at), (3, 20), "failed payload rolls back the metadata bump");
    }

    #[test]
    fn changed_file_images_invalidate_ocr_and_request_recognition_again() {
        let c = conn();
        let first_hash = "a".repeat(64);
        let next_hash = "b".repeat(64);
        let file = NewClip {
            kind: Some(Kind::Files), text: Some("fixture.png"), blob_hash: Some(&first_hash),
            hash: "f:ocr-fixture", at: 10, ..Default::default()
        };
        let first = upsert(&c, &file).unwrap();
        assert!(first.inserted && first.image_changed);
        c.execute("UPDATE clips SET ocr_text = 'previous screenshot words' WHERE id = ?1", [first.id]).unwrap();
        let ocr = || c.query_row("SELECT ocr_text FROM clips WHERE id = ?1", [first.id], |r| r.get::<_, Option<String>>(0)).unwrap();
        assert!(!upsert(&c, &file).unwrap().image_changed);
        assert_eq!(ocr().as_deref(), Some("previous screenshot words"));

        let changed = NewClip { blob_hash: Some(&next_hash), at: 20, ..file };
        // Import does not replace the currently captured image or its recognized text.
        assert!(!upsert_imported(&c, &changed).unwrap().image_changed);
        assert_eq!(ocr().as_deref(), Some("previous screenshot words"));
        let refreshed = upsert(&c, &changed).unwrap();
        assert_eq!(refreshed.id, first.id);
        assert!(!refreshed.inserted && refreshed.image_changed);
        assert_eq!(ocr(), None);
        assert!(list(&c, &ListQuery { query: Some("screenshot".into()), limit: 50, ..Default::default() }).unwrap().is_empty());

        c.execute("UPDATE clips SET ocr_text = 'current image words' WHERE id = ?1", [first.id]).unwrap();
        let no_image = upsert(&c, &NewClip { blob_hash: None, at: 30, ..changed }).unwrap();
        assert!(!no_image.image_changed, "a non-image replacement must not start OCR");
        assert_eq!(ocr(), None);
        c.execute("INSERT INTO clips_fts(clips_fts, rank) VALUES ('integrity-check', 1)", []).unwrap();
    }

    #[test]
    fn prune_respects_age_count_and_pins() {
        let c = conn();
        let day = 86_400_000;
        let now = 100 * day;
        for (i, h) in ["old", "pinned_old", "n1", "n2", "n3"].iter().enumerate() {
            let at = if h.contains("old") { now - 40 * day } else { now - (i as i64) * 1000 };
            upsert(&c, &text_clip(h, at)).unwrap();
        }
        c.execute("UPDATE clips SET pinned = 1 WHERE hash = 'pinned_old'", []).unwrap();

        let removed = prune(&c, now, 30, 2).unwrap();
        assert_eq!(removed.len(), 2); // "old" by age, "n3" by count
        let left: Vec<String> = c
            .prepare("SELECT hash FROM clips ORDER BY hash")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert_eq!(left, ["n1", "n2", "pinned_old"]);
    }

    #[test]
    fn unlimited_settings_keep_everything() {
        let c = conn();
        upsert(&c, &text_clip("x", 0)).unwrap();
        assert!(prune(&c, i64::MAX / 2, 0, 0).unwrap().is_empty());
    }

    #[test]
    fn referenced_blobs_includes_notes() {
        let c = conn();
        upsert(&c, &NewClip { blob_hash: Some("b1"), ..text_clip("img", 0) }).unwrap();
        c.execute("INSERT INTO notes (id, doc, content_text, created_at, updated_at) VALUES (1, '{}', '', 0, 0)", []).unwrap();
        c.execute("INSERT INTO note_blobs VALUES (1, 'b2')", []).unwrap();
        let set = referenced_blobs(&c).unwrap();
        assert_eq!(set, ["b1".to_string(), "b2".to_string()].into());
    }

    #[test]
    fn list_filters_tabs_and_search() {
        let c = conn();
        let rows = [
            ("t:1", Kind::Text, "서울특별시 강남구 테헤란로"),
            ("t:2", Kind::Link, "https://tauri.app"),
            ("t:3", Kind::Code, "cargo tauri build"),
            ("t:4", Kind::Email, "a@b.com"),
        ];
        for (i, (h, k, t)) in rows.iter().enumerate() {
            let clip = NewClip { kind: Some(*k), text: Some(t), byte_size: 1, hash: h, at: i as i64, ..Default::default() };
            upsert(&c, &clip).unwrap();
        }
        set_pinned(&c, 1, true).unwrap();
        let ids = |q: ListQuery| list(&c, &q).unwrap().into_iter().map(|x| x.id).collect::<Vec<_>>();
        let q = |query: Option<&str>, tab: Tab| ListQuery { query: query.map(Into::into), tab, limit: 50, ..Default::default() };

        assert_eq!(ids(q(None, Tab::All)), [4, 3, 2, 1]);
        assert_eq!(ids(q(None, Tab::Text)), [4, 3, 1]);
        assert_eq!(ids(q(None, Tab::Pinned)), [1]);
        assert_eq!(ids(q(Some("tauri"), Tab::All)), [3, 2]);
        assert_eq!(ids(q(Some("강남"), Tab::All)), [1]);
        assert!(ids(q(Some("50%"), Tab::All)).is_empty());
        assert!(ids(q(Some("\"quote"), Tab::All)).is_empty());
        // Tokens are AND'ed regardless of order/distance; short tokens use LIKE.
        assert_eq!(ids(q(Some("테헤란로 서울특별시"), Tab::All)), [1]);
        assert_eq!(ids(q(Some("서울  강남"), Tab::All)), [1]);
        assert!(ids(q(Some("서울 tauri"), Tab::All)).is_empty());
        // Source app / window title / origin URL are searchable.
        c.execute("UPDATE clips SET source_exe = 'chrome.exe', source_title = '회의록 - Docs', origin_url = 'https://ex.org/x' WHERE id = 4", []).unwrap();
        assert_eq!(ids(q(Some("chrome"), Tab::All)), [4]);
        assert_eq!(ids(q(Some("회의록 a@b"), Tab::All)), [4]);
        assert_eq!(ids(q(Some("ex.org"), Tab::All)), [4]);
        assert_eq!(ids(ListQuery { limit: 2, offset: 2, ..Default::default() }), [2, 1]);
    }

    #[test]
    fn text_tab_includes_code_without_reclassifying_or_including_images_and_links() {
        let c = conn();
        let fixtures = [
            ("plain", Kind::Text, "ordinary words"),
            ("code", Kind::Code, "const value = 1;"),
            ("image", Kind::Image, ""),
            ("link", Kind::Link, "https://example.com"),
        ];
        let ids: Vec<i64> = fixtures
            .iter()
            .enumerate()
            .map(|(i, (hash, kind, text))| {
                upsert(
                    &c,
                    &NewClip {
                        kind: Some(*kind),
                        text: Some(text),
                        blob_hash: (*kind == Kind::Image).then_some("image-blob"),
                        hash,
                        at: i as i64,
                        ..Default::default()
                    },
                )
                .unwrap()
                .id
            })
            .collect();
        let query = |tab| ListQuery { tab, limit: 50, ..Default::default() };
        let text_rows = list(&c, &query(Tab::Text)).unwrap();
        assert_eq!(text_rows.iter().map(|clip| clip.id).collect::<Vec<_>>(), [ids[1], ids[0]]);
        assert_eq!(text_rows.iter().map(|clip| clip.kind.as_str()).collect::<Vec<_>>(), ["code", "text"]);
        assert_eq!(
            list(&c, &query(Tab::All)).unwrap().iter().map(|clip| clip.id).collect::<Vec<_>>(),
            [ids[3], ids[2], ids[1], ids[0]]
        );
        // Keep accepting the legacy filter even though the flyout no longer exposes a code tab.
        assert_eq!(
            list(&c, &query(Tab::Code)).unwrap().iter().map(|clip| clip.id).collect::<Vec<_>>(),
            [ids[1]]
        );
        let search = ListQuery { query: Some("const".into()), ..query(Tab::Text) };
        assert_eq!(list(&c, &search).unwrap()[0].id, ids[1]);
    }

    #[test]
    fn new_images_stay_ahead_of_pinned_history_across_search_and_pages() {
        let c = conn();
        let add_image = |hash: &str, at| upsert(&c, &NewClip {
            kind: Some(Kind::Image), blob_hash: Some(hash), hash,
            source_title: Some("history image"), at, ..Default::default()
        }).unwrap();
        let first = add_image("image-first", 10).id;
        let second = add_image("image-second", 20).id;
        set_pinned_many(&c, &[first, second], true).unwrap();
        let listed = |q| list(&c, &q).unwrap().into_iter().map(|clip| clip.id).collect::<Vec<_>>();
        let query = |tab, search: Option<&str>| ListQuery {
            tab, query: search.map(Into::into), limit: 50, ..Default::default()
        };

        let third = add_image("image-third", 30).id;
        assert_eq!(listed(query(Tab::All, None)), [third, second, first]);
        // A second image arriving in the same millisecond still goes in front.
        let fourth = add_image("image-fourth", 30).id;
        for tab in [Tab::All, Tab::Image] {
            for search in [None, Some("history")] {
                assert_eq!(listed(query(tab, search)), [fourth, third, second, first]);
                assert_eq!(listed(ListQuery { limit: 2, ..query(tab, search) }), [fourth, third]);
                assert_eq!(listed(ListQuery { limit: 2, offset: 2, ..query(tab, search) }), [second, first]);
                assert_eq!(listed(ListQuery { pinned_only: true, ..query(tab, search) }), [second, first]);
            }
        }
        set_pinned(&c, third, true).unwrap();
        assert_eq!(listed(query(Tab::Image, None)), [fourth, third, second, first]);
        set_pinned(&c, third, false).unwrap();
        assert_eq!(listed(query(Tab::Image, None)), [fourth, third, second, first]);

        // Recopying a saved image keeps its place, pin and identity.
        let recopied = add_image("image-first", 40);
        assert!(!recopied.inserted);
        assert_eq!(recopied.id, first);
        assert!(get(&c, first).unwrap().unwrap().pinned);
        assert_eq!(listed(query(Tab::Image, None)), [fourth, third, second, first]);
        let fifth = add_image("image-fifth", 50).id;
        assert_eq!(listed(query(Tab::Image, None)), [fifth, fourth, third, second, first]);
        assert!(get(&c, second).unwrap().unwrap().pinned);
    }

    #[test]
    fn pinned_only_combines_kind_search_and_paging_before_returning_rows() {
        let c = conn();
        let fixtures = [
            (Kind::Text, true, None, "find alpha"),
            (Kind::Text, false, None, "find alpha unpinned"),
            (Kind::Code, true, None, "find code"),
            (Kind::Image, true, Some("image"), "find image"),
            (Kind::Image, false, Some("image-free"), "find image unpinned"),
            (Kind::Files, true, Some("file-image"), "find file preview"),
            (Kind::Files, true, None, "find ordinary file"),
            (Kind::Link, true, None, "find link"),
            (Kind::Link, false, None, "find link unpinned"),
            (Kind::Email, true, None, "find email"),
            (Kind::Color, true, None, "find color"),
            (Kind::Text, true, None, "different words"),
        ];
        let mut ids = Vec::new();
        for (index, (kind, pinned, blob, text)) in fixtures.iter().enumerate() {
            let hash = format!("filter-{index}");
            let id = upsert(&c, &NewClip {
                kind: Some(*kind), text: Some(text), blob_hash: *blob, hash: &hash,
                at: index as i64, ..Default::default()
            }).unwrap().id;
            set_pinned(&c, id, *pinned).unwrap();
            ids.push(id);
        }
        let query = |tab| ListQuery { tab, pinned_only: true, query: Some("find".into()), limit: 50, ..Default::default() };
        let listed = |q| list(&c, &q).unwrap().iter().map(|clip| clip.id).collect::<Vec<_>>();
        assert_eq!(listed(query(Tab::All)), [ids[10], ids[9], ids[7], ids[6], ids[5], ids[3], ids[2], ids[0]]);
        assert_eq!(listed(query(Tab::Text)), [ids[10], ids[9], ids[2], ids[0]]);
        assert_eq!(listed(query(Tab::Image)), [ids[5], ids[3]]);
        assert_eq!(listed(query(Tab::Link)), [ids[7]]);
        assert_eq!(listed(ListQuery { offset: 1, limit: 1, ..query(Tab::Image) }), [ids[3]]);
        assert_eq!(listed(ListQuery { pinned_only: false, ..query(Tab::Image) }), [ids[5], ids[4], ids[3]]);
        assert!(listed(ListQuery { query: Some("image unpinned".into()), ..query(Tab::Image) }).is_empty());
        set_pinned(&c, ids[3], false).unwrap();
        assert_eq!(listed(query(Tab::Image)), [ids[5]]);
    }

    #[test]
    fn pinned_only_query_defaults_false_and_keeps_legacy_pinned_requests() {
        let c = conn();
        let first = upsert(&c, &text_clip("pinned fixture", 1)).unwrap().id;
        upsert(&c, &text_clip("ordinary fixture", 2)).unwrap();
        set_pinned(&c, first, true).unwrap();
        let old: ListQuery = serde_json::from_value(serde_json::json!({ "tab": "all", "limit": 50 })).unwrap();
        assert!(!old.pinned_only);
        assert_eq!(list(&c, &old).unwrap().len(), 2);
        for request in [
            serde_json::json!({ "tab": "pinned", "limit": 50 }),
            serde_json::json!({ "tab": "pinned", "limit": 50, "pinnedOnly": false }),
            serde_json::json!({ "tab": "all", "limit": 50, "pinnedOnly": true }),
        ] {
            let rows = list(&c, &serde_json::from_value(request).unwrap()).unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].id, first);
        }
        assert!(serde_json::from_value::<ListQuery>(serde_json::json!({ "limit": 50, "pinnedOnly": "true" })).is_err());
    }

    #[test]
    fn using_or_recopying_a_clip_keeps_its_position() {
        let c = conn();
        upsert(&c, &text_clip("a", 1)).unwrap();
        upsert(&c, &text_clip("b", 2)).unwrap();
        mark_used(&c, 1, 3).unwrap();
        assert!(!upsert(&c, &text_clip("a", 4)).unwrap().inserted);
        let rows = list(&c, &ListQuery { limit: 2, ..Default::default() }).unwrap();
        assert_eq!(rows.iter().map(|clip| clip.id).collect::<Vec<_>>(), [2, 1]);
        assert_eq!((rows[1].use_count, rows[1].copy_count, rows[1].created_at, rows[1].last_used_at), (1, 2, 1, 4));
        assert_eq!(delete(&c, &[1, 2, 99]).unwrap(), 2);
        assert_eq!(count(&c).unwrap(), 0);
    }

    #[test]
    fn bulk_delete_and_pin_roll_back_every_row_on_sql_failure() {
        let c = conn();
        upsert(&c, &text_clip("a", 1)).unwrap();
        upsert(&c, &text_clip("b", 2)).unwrap();
        c.execute_batch("CREATE TRIGGER reject_delete BEFORE DELETE ON clips WHEN old.id = 2 BEGIN SELECT RAISE(FAIL, 'blocked'); END;").unwrap();
        assert!(delete(&c, &[1, 2]).is_err());
        assert_eq!(count(&c).unwrap(), 2);
        c.execute_batch("CREATE TRIGGER reject_pin BEFORE UPDATE OF pinned ON clips WHEN old.id = 2 BEGIN SELECT RAISE(FAIL, 'blocked'); END;").unwrap();
        assert!(set_pinned_many(&c, &[1, 2], true).is_err());
        assert!(!get(&c, 1).unwrap().unwrap().pinned);
        c.execute_batch("DROP TRIGGER reject_pin;").unwrap();
        set_pinned_many(&c, &[1, 2], true).unwrap();
        assert!(get(&c, 1).unwrap().unwrap().pinned && get(&c, 2).unwrap().unwrap().pinned);
    }

    #[test]
    fn recent_source_exes_follows_display_order_uses_index_dedupes_unicode_and_is_read_only() {
        let c = conn();
        assert!(recent_source_exes(&c, 10, 100, |s| Some(s.to_string())).unwrap().is_empty());

        for (hash, exe, at) in [
            ("r1", Some("OldPasted.exe"), 10),
            ("r2", None, 15),
            ("r3", Some(""), 16),
            ("r4", Some("Second.exe"), 20),
            ("r5", Some("FIRST.EXE"), 20),
            ("r6", Some("üapp.EXE"), 25),
            ("r7", Some("Third.exe"), 30),
            ("r8", Some("ÜApp.exe"), 35),
        ] {
            upsert(&c, &NewClip { source_exe: exe, ..text_clip(hash, at) }).unwrap();
        }
        // Pasting an old clip or recopying it updates last_used_at for retention, never display order.
        mark_used(&c, 1, 100).unwrap();
        upsert(&c, &NewClip { source_exe: Some("RecopiedOld.exe"), ..text_clip("r1", 110) }).unwrap();

        let all = recent_source_exes(&c, 10, 100, |s| (!s.trim().is_empty()).then(|| s.to_string())).unwrap();
        // Matches `clips::list` (`created_at DESC, id DESC`); same created_at (20) breaks ties by id DESC.
        assert_eq!(all, vec!["ÜApp.exe", "Third.exe", "FIRST.EXE", "Second.exe", "RecopiedOld.exe"]);
        assert_eq!(recent_source_exes(&c, 2, 100, |s| Some(s.to_string())).unwrap(), vec!["ÜApp.exe", "Third.exe"]);
        assert!(recent_source_exes(&c, 0, 100, |s| Some(s.to_string())).unwrap().is_empty());
        assert!(recent_source_exes(&c, 10, 0, |s| Some(s.to_string())).unwrap().is_empty());
        assert_eq!(count(&c).unwrap(), 8);

        let plan: Vec<String> = c
            .prepare(
                "EXPLAIN QUERY PLAN SELECT source_exe FROM clips
                 WHERE source_exe IS NOT NULL AND source_exe != ''
                 ORDER BY created_at DESC, id DESC LIMIT 100",
            )
            .unwrap()
            .query_map([], |r| r.get(3))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert!(plan.iter().any(|line| line.contains("clips_recent")), "{plan:?}");
        assert!(!plan.iter().any(|line| line.contains("TEMP B-TREE")), "{plan:?}");
    }

    #[test]
    fn list_filters_by_tags_untagged_and_detail_returns_full_text() {
        let c = conn();
        let long_text = "가".repeat(600);
        let c1 = upsert(&c, &NewClip { text: Some(&long_text), hash: "t1", at: 10, ..Default::default() }).unwrap().id;
        let c2 = upsert(&c, &NewClip { text: Some("second"), hash: "t2", at: 20, ..Default::default() }).unwrap().id;
        let c3 = upsert(&c, &NewClip { text: Some("untagged"), hash: "t3", at: 30, ..Default::default() }).unwrap().id;

        let work = crate::db::tags::create(&c, "업무", Some("#2563eb"), 1).unwrap();
        let refs = crate::db::tags::create(&c, "링크", Some("#059669"), 2).unwrap();
        crate::db::tags::set_clip_tag(&c, c1, work.id, true, 100).unwrap();
        crate::db::tags::set_clip_tag(&c, c2, refs.id, true, 101).unwrap();

        let ids = |q: ListQuery| list(&c, &q).unwrap().into_iter().map(|x| x.id).collect::<Vec<_>>();
        assert_eq!(ids(ListQuery { tag_ids: vec![work.id], limit: 20, ..Default::default() }), vec![c1]);
        assert_eq!(ids(ListQuery { tag_ids: vec![work.id, refs.id], limit: 20, ..Default::default() }), vec![c2, c1]);
        assert_eq!(ids(ListQuery { untagged_only: true, limit: 20, ..Default::default() }), vec![c3]);

        let d = detail(&c, c1).unwrap().unwrap();
        assert_eq!(d.clip.preview.as_deref().map(|s| s.chars().count()), Some(400));
        assert_eq!(d.full_text.as_deref(), Some(long_text.as_str()));
        assert_eq!(d.clip.tag_ids, vec![work.id]);
    }
}
