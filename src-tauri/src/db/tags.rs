//! Clipboard tags CRUD and clip-to-tag assignments (M:N).

use std::collections::HashMap;

use r2d2_sqlite::rusqlite::{Connection, OptionalExtension, params, params_from_iter};
use serde::Serialize;

use crate::error::{AppError, AppResult};
use crate::i18n::t;

pub const MAX_TAG_NAME_CHARS: usize = 40;
pub const PALETTE: [&str; 6] = [
    "#2563eb", "#059669", "#d97706", "#7c3aed", "#e11d48", "#475569",
];

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Tag {
    pub id: i64,
    pub name: String,
    pub color: String,
    pub sort_order: i64,
    pub clip_count: i64,
}

fn normalize_name(raw: &str) -> AppResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::Other(t("err.tagNameEmpty")));
    }
    if trimmed.chars().count() > MAX_TAG_NAME_CHARS {
        return Err(AppError::Other(t("err.tagNameTooLong")));
    }
    Ok(trimmed.to_owned())
}

fn normalize_color(raw: Option<&str>, fallback_index: usize) -> String {
    if let Some(value) = raw.map(str::trim)
        && value.len() == 7
        && value.starts_with('#')
        && value.bytes().skip(1).all(|b| b.is_ascii_hexdigit())
    {
        return value.to_ascii_lowercase();
    }
    PALETTE[fallback_index % PALETTE.len()].to_owned()
}

fn is_unique_violation(err: &r2d2_sqlite::rusqlite::Error) -> bool {
    matches!(
        err,
        r2d2_sqlite::rusqlite::Error::SqliteFailure(code, _)
            if code.extended_code == r2d2_sqlite::rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE
                || code.code == r2d2_sqlite::rusqlite::ErrorCode::ConstraintViolation
    )
}

pub fn list(conn: &Connection) -> AppResult<Vec<Tag>> {
    let mut stmt = conn.prepare(
        "SELECT t.id, t.name, t.color, t.sort_order, count(ct.clip_id)
         FROM tags t
         LEFT JOIN clip_tags ct ON ct.tag_id = t.id
         GROUP BY t.id
         ORDER BY t.sort_order ASC, t.id ASC",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok(Tag {
            id: r.get(0)?,
            name: r.get(1)?,
            color: r.get(2)?,
            sort_order: r.get(3)?,
            clip_count: r.get(4)?,
        })
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

pub fn get(conn: &Connection, id: i64) -> AppResult<Option<Tag>> {
    Ok(conn
        .query_row(
            "SELECT t.id, t.name, t.color, t.sort_order,
                    (SELECT count(*) FROM clip_tags ct WHERE ct.tag_id = t.id)
             FROM tags t
             WHERE t.id = ?1",
            [id],
            |r| {
                Ok(Tag {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    color: r.get(2)?,
                    sort_order: r.get(3)?,
                    clip_count: r.get(4)?,
                })
            },
        )
        .optional()?)
}

pub fn create(conn: &Connection, name: &str, color: Option<&str>, now: i64) -> AppResult<Tag> {
    let name = normalize_name(name)?;
    let count: i64 = conn.query_row("SELECT count(*) FROM tags", [], |r| r.get(0))?;
    let next_order: i64 =
        conn.query_row("SELECT coalesce(max(sort_order), -1) + 1 FROM tags", [], |r| r.get(0))?;
    let color = normalize_color(color, count.max(0) as usize);
    let inserted = conn.execute(
        "INSERT INTO tags (name, color, sort_order, created_at) VALUES (?1, ?2, ?3, ?4)",
        params![name, color, next_order, now],
    );
    match inserted {
        Ok(_) => {
            let id = conn.last_insert_rowid();
            Ok(Tag { id, name, color, sort_order: next_order, clip_count: 0 })
        }
        Err(err) if is_unique_violation(&err) => Err(AppError::Other(t("err.tagDuplicate"))),
        Err(err) => Err(err.into()),
    }
}

pub fn update(conn: &Connection, id: i64, name: Option<&str>, color: Option<&str>) -> AppResult<Tag> {
    let existing = get(conn, id)?.ok_or_else(|| AppError::Other(t("err.tagNotFound")))?;
    let next_name = match name {
        Some(raw) => normalize_name(raw)?,
        None => existing.name,
    };
    let next_color = match color {
        Some(raw) => normalize_color(Some(raw), 0),
        None => existing.color,
    };
    let updated = conn.execute(
        "UPDATE tags SET name = ?2, color = ?3 WHERE id = ?1",
        params![id, next_name, next_color],
    );
    match updated {
        Ok(_) => get(conn, id)?.ok_or_else(|| AppError::Other(t("err.tagNotFound"))),
        Err(err) if is_unique_violation(&err) => Err(AppError::Other(t("err.tagDuplicate"))),
        Err(err) => Err(err.into()),
    }
}

pub fn delete(conn: &Connection, id: i64) -> AppResult<bool> {
    let changed = conn.execute("DELETE FROM tags WHERE id = ?1", [id])?;
    Ok(changed > 0)
}

pub fn set_clip_tag(conn: &Connection, clip_id: i64, tag_id: i64, assigned: bool, now: i64) -> AppResult<()> {
    if assigned {
        let clip_exists: bool =
            conn.query_row("SELECT EXISTS(SELECT 1 FROM clips WHERE id = ?1)", [clip_id], |r| r.get(0))?;
        if !clip_exists {
            return Err(AppError::Other(t("err.clipNotFound")));
        }
        let tag_exists: bool =
            conn.query_row("SELECT EXISTS(SELECT 1 FROM tags WHERE id = ?1)", [tag_id], |r| r.get(0))?;
        if !tag_exists {
            return Err(AppError::Other(t("err.tagNotFound")));
        }
        conn.execute(
            "INSERT OR IGNORE INTO clip_tags (clip_id, tag_id, created_at) VALUES (?1, ?2, ?3)",
            params![clip_id, tag_id, now],
        )?;
    } else {
        conn.execute(
            "DELETE FROM clip_tags WHERE clip_id = ?1 AND tag_id = ?2",
            params![clip_id, tag_id],
        )?;
    }
    Ok(())
}

pub fn set_clip_tag_many(
    conn: &Connection,
    clip_ids: &[i64],
    tag_id: i64,
    assigned: bool,
    now: i64,
) -> AppResult<usize> {
    if clip_ids.is_empty() {
        return Ok(0);
    }
    let tx = conn.unchecked_transaction()?;
    if assigned {
        let tag_exists: bool =
            tx.query_row("SELECT EXISTS(SELECT 1 FROM tags WHERE id = ?1)", [tag_id], |r| r.get(0))?;
        if !tag_exists {
            return Err(AppError::Other(t("err.tagNotFound")));
        }
    }
    let mut changed = 0usize;
    if assigned {
        let mut stmt = tx.prepare(
            "INSERT OR IGNORE INTO clip_tags (clip_id, tag_id, created_at)
             SELECT id, ?2, ?3 FROM clips WHERE id = ?1",
        )?;
        for &clip_id in clip_ids {
            changed += stmt.execute(params![clip_id, tag_id, now])?;
        }
    } else {
        let mut stmt = tx.prepare("DELETE FROM clip_tags WHERE clip_id = ?1 AND tag_id = ?2")?;
        for &clip_id in clip_ids {
            changed += stmt.execute(params![clip_id, tag_id])?;
        }
    }
    tx.commit()?;
    Ok(changed)
}

/// Loads tag IDs (in tag display order) for a batch of clip IDs in a single query.
pub fn clip_tag_ids_map(conn: &Connection, clip_ids: &[i64]) -> AppResult<HashMap<i64, Vec<i64>>> {
    let mut map: HashMap<i64, Vec<i64>> = HashMap::new();
    if clip_ids.is_empty() {
        return Ok(map);
    }
    let placeholders = vec!["?"; clip_ids.len()].join(", ");
    let sql = format!(
        "SELECT ct.clip_id, ct.tag_id
         FROM clip_tags ct
         JOIN tags t ON t.id = ct.tag_id
         WHERE ct.clip_id IN ({placeholders})
         ORDER BY t.sort_order ASC, t.id ASC"
    );
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query(params_from_iter(clip_ids.iter()))?;
    while let Some(row) = rows.next()? {
        let clip_id: i64 = row.get(0)?;
        let tag_id: i64 = row.get(1)?;
        map.entry(clip_id).or_default().push(tag_id);
    }
    Ok(map)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::clips::{self, ListQuery, NewClip};

    fn db() -> Connection {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        crate::db::migrations::run(&mut conn).unwrap();
        conn
    }

    #[test]
    fn tag_crud_validates_duplicates_and_cascades_cleanly() {
        let c = db();
        let clip1 = clips::upsert(&c, &NewClip { text: Some("alpha"), hash: "h1", at: 10, ..Default::default() }).unwrap().id;
        let clip2 = clips::upsert(&c, &NewClip { text: Some("beta"), hash: "h2", at: 20, ..Default::default() }).unwrap().id;

        assert!(create(&c, "   ", None, 1).is_err());
        assert!(create(&c, &"가".repeat(MAX_TAG_NAME_CHARS + 1), None, 1).is_err());

        let work = create(&c, "업무", Some("#2563eb"), 1).unwrap();
        assert!(create(&c, "업무", None, 2).is_err());
        let refs = create(&c, "Links", None, 2).unwrap();
        assert!(create(&c, "links", None, 3).is_err());

        set_clip_tag(&c, clip1, work.id, true, 100).unwrap();
        set_clip_tag_many(&c, &[clip1, clip2], refs.id, true, 101).unwrap();

        let listed = list(&c).unwrap();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].clip_count, 1);
        assert_eq!(listed[1].clip_count, 2);

        let updated = update(&c, work.id, Some("프로젝트"), Some("#059669")).unwrap();
        assert_eq!(updated.name, "프로젝트");
        assert_eq!(updated.color, "#059669");

        // Deleting a tag keeps clips intact and cascades clip_tags.
        assert!(delete(&c, work.id).unwrap());
        assert_eq!(clips::count(&c).unwrap(), 2);
        let remaining = clips::list(&c, &ListQuery { limit: 10, ..Default::default() }).unwrap();
        assert_eq!(remaining.iter().find(|x| x.id == clip1).unwrap().tag_ids, vec![refs.id]);
    }
}
