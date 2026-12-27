use r2d2_sqlite::rusqlite::Connection;

use crate::error::{AppError, AppResult};

/// Ordered schema migrations; index + 1 is stored in PRAGMA user_version.
pub fn latest_version() -> i64 {
    MIGRATIONS.len() as i64
}

const MIGRATIONS: &[&str] = &[
    include_str!("migrations/0001_init.sql"),
    include_str!("migrations/0002_note_title_markdown.sql"),
    include_str!("migrations/0003_note_background.sql"),
    include_str!("migrations/0004_note_list_indexes.sql"),
    include_str!("migrations/0005_note_transparency.sql"),
    include_str!("migrations/0006_background_choices.sql"),
    include_str!("migrations/0007_note_background_opacity.sql"),
    include_str!("migrations/0008_note_desk.sql"),
    include_str!("migrations/0009_existing_install_defaults.sql"),
    include_str!("migrations/0010_clip_recent_order.sql"),
    include_str!("migrations/0011_clip_source_metadata.sql"),
    include_str!("migrations/0012_clip_chronological_order.sql"),
    include_str!("migrations/0013_clip_stable_order.sql"),
    include_str!("migrations/0014_note_background_lock.sql"),
    include_str!("migrations/0015_note_items.sql"),
    include_str!("migrations/0016_note_edit_lock.sql"),
    include_str!("migrations/0017_clip_tags.sql"),
];

/// Build an actual historical schema for upgrade and backup regression fixtures.
#[cfg(test)]
pub(crate) fn test_schema_at(conn: &Connection, version: usize) {
    assert!(version <= MIGRATIONS.len());
    for sql in &MIGRATIONS[..version] { conn.execute_batch(sql).unwrap(); }
    conn.pragma_update(None, "user_version", version as i64).unwrap();
}

pub fn run(conn: &mut Connection) -> AppResult<()> {
    let current: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if current > MIGRATIONS.len() as i64 {
        return Err(AppError::NewerSchema { found: current, supported: MIGRATIONS.len() as i64 });
    }
    for (i, sql) in MIGRATIONS.iter().enumerate().skip(current as usize) {
        let tx = conn.transaction()?;
        tx.execute_batch(sql)?;
        tx.pragma_update(None, "user_version", (i + 1) as i64)?;
        tx.commit()?;
        log::info!("applied migration v{}", i + 1);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn migrated() -> Connection {
        let mut conn = Connection::open_in_memory().unwrap();
        run(&mut conn).unwrap();
        conn
    }

    #[test]
    fn applies_all_and_is_idempotent() {
        let mut conn = migrated();
        run(&mut conn).unwrap();
        let v: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0)).unwrap();
        assert_eq!(v, MIGRATIONS.len() as i64);
    }

    #[test]
    fn v9_clip_order_upgrade_preserves_data_and_matches_a_fresh_schema() {
        assert_clip_index_upgrade(9);
    }

    #[test]
    fn v10_metadata_index_upgrade_preserves_data_and_matches_a_fresh_schema() {
        assert_clip_index_upgrade(10);
    }

    #[test]
    fn v11_chronological_index_upgrade_preserves_data_and_matches_a_fresh_schema() {
        assert_clip_index_upgrade(11);
    }

    #[test]
    fn v12_stable_order_index_upgrade_preserves_data_and_matches_a_fresh_schema() {
        assert_clip_index_upgrade(12);
    }

    fn assert_clip_index_upgrade(version: usize) {
        use r2d2_sqlite::rusqlite::types::Value;
        let mut conn = Connection::open_in_memory().unwrap();
        test_schema_at(&conn, version);
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        conn.execute_batch(
            "INSERT INTO clips(id,kind,text,html,ocr_text,byte_size,hash,source_exe,source_title,origin_url,pinned,created_at,last_used_at)
             VALUES (7,'text','서울특별시 meeting','<b>meeting</b>',NULL,30,'first','editor.exe','회의','https://example.test',1,10,40),
                    (13,'image',NULL,NULL,'이미지 meeting',40,'second',NULL,NULL,NULL,0,10,30),
                    (21,'text','meeting final',NULL,NULL,13,'third',NULL,NULL,NULL,0,11,30);
             INSERT INTO notes(id,doc,content_text,title,color,created_at,updated_at,z)
             VALUES (42,'{}','보존할 meeting','보존 제목','blue',10,20,3);
             INSERT INTO note_blobs VALUES (42,'fixture-image');
             INSERT INTO settings VALUES ('retention_days','14'),('onboarding_done','true'),('custom_fixture','\"keep me\"');",
        ).unwrap();
        let data = |db: &Connection| -> Vec<Vec<Vec<Value>>> {
            let mut tables: Vec<String> = ["clips", "notes", "note_blobs", "settings"].into_iter().map(String::from).collect();
            tables.extend(db.prepare(
                "SELECT name FROM sqlite_master WHERE type='table'
                 AND (name GLOB 'clips_fts_*' OR name GLOB 'notes_fts_*') ORDER BY name",
            ).unwrap().query_map([], |row| row.get::<_, String>(0)).unwrap()
                .collect::<Result<Vec<_>, _>>().unwrap());
            tables.iter().map(|table| {
                // v14 adds notes.bg_locked and v16 notes.edit_locked; every column that existed before must be unchanged.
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
        let schema = |db: &Connection| -> Vec<(String, String, Option<String>)> {
            db.prepare("SELECT type,name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").unwrap()
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).unwrap()
                .collect::<Result<Vec<_>, _>>().unwrap()
        };
        let before = data(&conn);
        run(&mut conn).unwrap();
        assert_eq!(data(&conn), before, "index migration must preserve every user column and FTS shadow row");
        assert_eq!(conn.query_row("SELECT count(*) FROM notes WHERE bg_locked <> 0 OR edit_locked <> 0", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        assert_eq!(schema(&conn), schema(&migrated()), "new and upgraded backup schemas must agree");
        let columns: Vec<(String, bool)> = conn.prepare(
            "SELECT name,desc FROM pragma_index_xinfo('clips_recent') WHERE key=1 ORDER BY seqno",
        ).unwrap().query_map([], |row| Ok((row.get(0)?, row.get(1)?))).unwrap()
            .collect::<Result<_, _>>().unwrap();
        assert_eq!(columns, vec![("created_at".into(), true), ("id".into(), true)]);
        let pinned_columns: Vec<(String, bool)> = conn.prepare(
            "SELECT name,desc FROM pragma_index_xinfo('clips_pinned_recent') WHERE key=1 ORDER BY seqno",
        ).unwrap().query_map([], |row| Ok((row.get(0)?, row.get(1)?))).unwrap()
            .collect::<Result<_, _>>().unwrap();
        assert_eq!(pinned_columns, columns);
        assert!(conn.query_row(
            "SELECT partial FROM pragma_index_list('clips') WHERE name='clips_pinned_recent'",
            [], |row| row.get::<_, bool>(0),
        ).unwrap(), "pinned-only index must not duplicate every history row");
        let metadata_columns: Vec<(String, bool)> = conn.prepare(
            "SELECT name,desc FROM pragma_index_xinfo('clips_source_metadata') WHERE key=1 ORDER BY seqno",
        ).unwrap().query_map([], |row| Ok((row.get(0)?, row.get(1)?))).unwrap()
            .collect::<Result<_, _>>().unwrap();
        assert_eq!(metadata_columns, vec![("id".into(), false), ("source_title".into(), false),
            ("source_exe".into(), false), ("origin_url".into(), false)]);
        let metadata_ids: Vec<i64> = crate::db::clips::list(&conn, &crate::db::clips::ListQuery {
            query: Some("editor.exe".into()), limit: 51, ..Default::default()
        }).unwrap().into_iter().map(|clip| clip.id).collect();
        assert_eq!(metadata_ids, [7]);
        let ids: Vec<i64> = crate::db::clips::list(&conn, &crate::db::clips::ListQuery {
            query: Some("meeting".into()), limit: 51, ..Default::default()
        }).unwrap().into_iter().map(|clip| clip.id).collect();
        assert_eq!(ids, [21, 13, 7], "first capture and descending IDs determine order regardless of pins or later use");
        let pinned_ids: Vec<i64> = crate::db::clips::list(&conn, &crate::db::clips::ListQuery {
            query: Some("meeting".into()), pinned_only: true, limit: 51, ..Default::default()
        }).unwrap().into_iter().map(|clip| clip.id).collect();
        assert_eq!(pinned_ids, [7], "pin state and pinned-only browsing survive the upgrade");
        for table in ["clips_fts", "notes_fts"] {
            conn.execute(&format!("INSERT INTO {table}({table},rank) VALUES('integrity-check',1)"), []).unwrap();
        }
        assert_eq!(conn.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0)).unwrap(), "ok");
        assert_eq!(conn.query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        let upgraded = schema(&conn);
        run(&mut conn).unwrap();
        assert_eq!(schema(&conn), upgraded);
        assert_eq!(data(&conn), before);
    }

    #[test]
    fn existing_installs_keep_their_retention_and_skip_the_welcome() {
        let setting = |conn: &Connection, key: &str| -> Option<String> {
            conn.query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| r.get(0)).ok()
        };
        // Fresh database: new defaults apply and the welcome screen is shown.
        let fresh = migrated();
        for key in ["retention_days", "max_items", "onboarding_done"] { assert_eq!(setting(&fresh, key), None, "{key}"); }

        // An install at v8 with data and default retention keeps 3 days / 100 items.
        let mut existing = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..8] { existing.execute_batch(sql).unwrap(); }
        existing.pragma_update(None, "user_version", 8).unwrap();
        existing.execute("INSERT INTO settings(key, value) VALUES ('autostart', 'true')", []).unwrap();
        run(&mut existing).unwrap();
        assert_eq!(setting(&existing, "retention_days").as_deref(), Some("3"));
        assert_eq!(setting(&existing, "max_items").as_deref(), Some("100"));
        assert_eq!(setting(&existing, "onboarding_done").as_deref(), Some("true"));

        // A value the user chose is never replaced.
        let mut chosen = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..8] { chosen.execute_batch(sql).unwrap(); }
        chosen.pragma_update(None, "user_version", 8).unwrap();
        chosen.execute("INSERT INTO settings(key, value) VALUES ('retention_days', '14')", []).unwrap();
        run(&mut chosen).unwrap();
        assert_eq!(setting(&chosen, "retention_days").as_deref(), Some("14"));
        assert_eq!(setting(&chosen, "max_items").as_deref(), Some("100"));
    }

    #[test]
    fn v4_notes_migrate_to_opaque_without_changing_content() {
        let mut conn = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..4] { conn.execute_batch(sql).unwrap(); }
        conn.pragma_update(None, "user_version", 4).unwrap();
        conn.execute("INSERT INTO notes(doc,content_text,created_at,updated_at) VALUES (?1,'existing note',10,20)", [crate::db::notes::EMPTY_DOC]).unwrap();
        run(&mut conn).unwrap();
        let note = crate::db::notes::get(&conn, 1).unwrap().unwrap();
        assert_eq!(note.content_text, "existing note");
        assert_eq!((note.created_at, note.updated_at, note.bg_transparent), (10, 20, false));
        assert!(conn.execute("UPDATE notes SET bg_transparent=2", []).is_err());
    }

    #[test]
    fn v5_background_migration_preserves_selected_image_and_note_values() {
        let mut conn = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..5] { conn.execute_batch(sql).unwrap(); }
        conn.pragma_update(None, "user_version", 5).unwrap();
        let hash = "a".repeat(64);
        conn.execute("INSERT INTO notes(doc,content_text,created_at,updated_at,bg_hash,bg_tint,bg_blur,bg_pos,bg_transparent)
            VALUES (?1,'existing',10,20,?2,42,1,0,1)", r2d2_sqlite::rusqlite::params![crate::db::notes::EMPTY_DOC, hash]).unwrap();
        run(&mut conn).unwrap();
        let note = crate::db::notes::get(&conn, 1).unwrap().unwrap();
        assert_eq!(note.bg_hash.as_deref(), Some(hash.as_str()));
        assert_eq!(note.bg_choices, vec![hash]);
        assert_eq!((note.bg_tint, note.bg_blur, note.bg_pos, note.bg_transparent), (42, true, 0, true));
        assert_eq!((note.content_text.as_str(), note.created_at, note.updated_at), ("existing", 10, 20));
        run(&mut conn).unwrap();
        assert_eq!(crate::db::notes::get(&conn, 1).unwrap().unwrap().bg_hash, note.bg_hash);
    }

    #[test]
    fn v6_opacity_migration_preserves_legacy_transparency_content_and_settings() {
        let mut conn = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..6] { conn.execute_batch(sql).unwrap(); }
        conn.pragma_update(None, "user_version", 6).unwrap();
        for transparent in [false, true] {
            conn.execute(
                "INSERT INTO notes(doc,content_text,title,color,created_at,updated_at,bg_transparent)
                 VALUES (?1,'existing body','existing title','blue',10,20,?2)",
                r2d2_sqlite::rusqlite::params![crate::db::notes::EMPTY_DOC, transparent],
            ).unwrap();
        }
        crate::db::settings::set(&conn, crate::db::settings::DEFAULT_NOTE_TRANSPARENT, &true).unwrap();
        run(&mut conn).unwrap();
        for (id, transparent) in [(1, false), (2, true)] {
            let note = crate::db::notes::get(&conn, id).unwrap().unwrap();
            assert_eq!((note.bg_opacity, note.bg_transparent), (100, transparent));
            assert_eq!((note.content_text.as_str(), note.title.as_str(), note.color.as_str()), ("existing body", "existing title", "blue"));
            assert_eq!((note.created_at, note.updated_at), (10, 20));
        }
        assert!(crate::db::settings::default_note_transparent(&conn).unwrap());
        assert_eq!(crate::db::settings::default_note_opacity(&conn).unwrap(), 100);
        for invalid in [-1, 101] {
            assert!(conn.execute("UPDATE notes SET bg_opacity=?1", [invalid]).is_err());
        }
        run(&mut conn).unwrap();
        assert_eq!(crate::db::notes::get(&conn, 2).unwrap().unwrap().effective_bg_opacity(), 0);
    }

    #[test]
    fn v7_notes_migrate_as_ordinary_windows() {
        let mut conn = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..7] { conn.execute_batch(sql).unwrap(); }
        conn.pragma_update(None, "user_version", 7).unwrap();
        conn.execute(
            "INSERT INTO notes(doc,content_text,title,color,created_at,updated_at,visible) VALUES (?1,'body','title','blue',10,20,1)",
            [crate::db::notes::EMPTY_DOC],
        ).unwrap();
        run(&mut conn).unwrap();
        let note = crate::db::notes::get(&conn, 1).unwrap().unwrap();
        assert!(note.visible && !note.desk);
        assert_eq!(crate::db::notes::visible_windows(&conn).unwrap().len(), 1);
        assert!(crate::db::notes::desk_windows(&conn).unwrap().is_empty());
    }

    #[test]
    fn v13_notes_migrate_unlocked_without_changing_appearance() {
        let mut conn = Connection::open_in_memory().unwrap();
        test_schema_at(&conn, 13);
        conn.execute(
            "INSERT INTO notes(doc,content_text,title,color,created_at,updated_at,bg_opacity) VALUES (?1,'body','title','blue',10,20,37)",
            [crate::db::notes::EMPTY_DOC],
        ).unwrap();
        run(&mut conn).unwrap();
        let note = crate::db::notes::get(&conn, 1).unwrap().unwrap();
        assert!(!note.bg_locked);
        assert_eq!((note.color.as_str(), note.bg_opacity, note.updated_at), ("blue", 37, 20));
        assert!(conn.execute("UPDATE notes SET bg_locked = 2", []).is_err());
    }

    #[test]
    fn v15_notes_migrate_editable() {
        let mut conn = Connection::open_in_memory().unwrap();
        test_schema_at(&conn, 15);
        conn.execute(
            "INSERT INTO notes(doc,content_text,title,color,created_at,updated_at,bg_locked) VALUES (?1,'body','title','blue',10,20,1)",
            [crate::db::notes::EMPTY_DOC],
        ).unwrap();
        run(&mut conn).unwrap();
        let note = crate::db::notes::get(&conn, 1).unwrap().unwrap();
        assert!(!note.edit_locked);
        assert!(note.bg_locked);
        assert_eq!((note.title.as_str(), note.updated_at), ("title", 20));
        assert!(conn.execute("UPDATE notes SET edit_locked = 2", []).is_err());
    }

    #[test]
    fn active_note_ordering_avoids_a_full_sort_without_analyze() {
        let conn = migrated();
        for (order, index) in [
            ("updated_at DESC, id DESC", "notes_list_updated"),
            ("created_at DESC, id DESC", "notes_list_created"),
            ("color, updated_at DESC, id DESC", "notes_list_color"),
        ] {
            let sql = format!("EXPLAIN QUERY PLAN SELECT id, substr(content_text, 1, 400) FROM notes
                WHERE deleted_at IS NULL AND (title LIKE '%meeting%' OR content_text LIKE '%meeting%')
                ORDER BY {order} LIMIT 51");
            let plan: Vec<String> = conn.prepare(&sql).unwrap().query_map([], |r| r.get(3)).unwrap()
                .collect::<Result<_, _>>().unwrap();
            assert!(plan.iter().any(|line| line.contains(index)), "{plan:?}");
            assert!(!plan.iter().any(|line| line.contains("TEMP B-TREE")), "{plan:?}");
        }
    }

    #[test]
    fn clip_recency_and_pinned_only_use_ordered_indexes_without_analyze() {
        let conn = migrated();
        for (filter, index) in [("", "clips_recent"), ("WHERE pinned = 1", "clips_pinned_recent")] {
            let sql = format!("EXPLAIN QUERY PLAN SELECT id, substr(text, 1, 400) FROM clips {filter}
                ORDER BY created_at DESC, id DESC LIMIT 51");
            let plan: Vec<String> = conn.prepare(&sql).unwrap().query_map([], |row| row.get(3)).unwrap()
                .collect::<Result<_, _>>().unwrap();
            assert!(plan.iter().any(|line| line.contains(index)), "{plan:?}");
            assert!(!plan.iter().any(|line| line.contains("TEMP B-TREE")), "{plan:?}");
        }
    }

    #[test]
    fn rejects_newer_schema() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "user_version", 999).unwrap();
        assert!(run(&mut conn).is_err());
    }

    #[test]
    fn clips_fts_trigram_matches_korean_substring() {
        let conn = migrated();
        conn.execute(
            "INSERT INTO clips (kind, text, byte_size, hash, created_at, last_used_at)
             VALUES ('text', '서울특별시 강남구 테헤란로', 10, 'h1', 0, 0)",
            [],
        )
        .unwrap();
        let hit: i64 = conn
            .query_row("SELECT rowid FROM clips_fts WHERE clips_fts MATCH '강남구'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(hit, 1);

        conn.execute("UPDATE clips SET text = '부산광역시 해운대구' WHERE id = 1", []).unwrap();
        let stale: i64 = conn
            .query_row("SELECT count(*) FROM clips_fts WHERE clips_fts MATCH '강남구'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(stale, 0);

        conn.execute("DELETE FROM clips WHERE id = 1", []).unwrap();
        let gone: i64 = conn
            .query_row("SELECT count(*) FROM clips_fts WHERE clips_fts MATCH '해운대'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(gone, 0);
    }

    #[test]
    fn notes_fts_tracks_content_text() {
        let conn = migrated();
        conn.execute(
            "INSERT INTO notes (doc, content_text, created_at, updated_at) VALUES ('{}', '디자인 리뷰 14:00', 0, 0)",
            [],
        )
        .unwrap();
        let hit: i64 = conn
            .query_row("SELECT count(*) FROM notes_fts WHERE notes_fts MATCH '디자인'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(hit, 1);
    }
}
