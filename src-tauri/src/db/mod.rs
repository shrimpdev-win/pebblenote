pub mod clips;
pub mod migrations;
pub mod notes;
pub mod settings;
pub mod tags;

use std::path::Path;

use r2d2_sqlite::SqliteConnectionManager;
use r2d2_sqlite::rusqlite::Connection;

use crate::error::AppResult;

pub type Pool = r2d2::Pool<SqliteConnectionManager>;

fn configure(conn: &mut Connection) -> Result<(), r2d2_sqlite::rusqlite::Error> {
    // The busy handler must exist before the WAL switch: that statement takes a lock another
    // connection opening at the same moment may hold, and without it the open fails at once.
    conn.busy_timeout(std::time::Duration::from_millis(5000))?;
    conn.pragma_update_and_check(None, "journal_mode", "WAL", |r| r.get::<_, String>(0))?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    conn.pragma_update(None, "temp_store", "MEMORY")?;
    conn.pragma_update(None, "cache_size", -8000)?;
    conn.pragma_update(None, "mmap_size", 67_108_864i64)?;
    // Freed pages that are rewritten anyway are zeroed, so deleted clips leave fewer traces.
    conn.pragma_update(None, "secure_delete", "FAST")?;
    Ok(())
}

pub fn open(path: &Path) -> AppResult<Pool> {
    // Migrate on one plain connection first: a damaged or newer database fails immediately
    // instead of after the pool's 30-second connection timeout, and no pooled connection
    // ever sees a half-migrated schema.
    {
        let mut conn = Connection::open(path)?;
        configure(&mut conn)?;
        migrations::run(&mut conn)?;
    }
    let manager = SqliteConnectionManager::file(path).with_init(configure);
    // One warm connection at startup; the rest open on demand and stay open, so caches and
    // prepared statements are not dropped by idle reconnects.
    let pool = r2d2::Pool::builder()
        .max_size(4)
        .min_idle(Some(1))
        .idle_timeout(None)
        .max_lifetime(None)
        .build(manager)?;
    Ok(pool)
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or_default()
}

/// Best-effort non-blocking WAL checkpoint for OS session shutdown / clean exit.
/// `PASSIVE` never waits on concurrent readers or writers, and a short pool timeout
/// guarantees the UI thread is never stalled during `WM_ENDSESSION`.
pub fn checkpoint_passive(pool: &Pool) {
    match pool.get_timeout(std::time::Duration::from_millis(200)) {
        Ok(conn) => {
            if let Err(error) = conn.execute_batch("PRAGMA wal_checkpoint(PASSIVE);") {
                log::warn!("sqlite passive wal_checkpoint: {error}");
            }
        }
        Err(error) => {
            log::warn!("sqlite wal_checkpoint pool: {error}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn passive_wal_checkpoint_flushes_committed_visible_notes() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("checkpoint.db");
        let pool = open(&db_path).unwrap();
        {
            let conn = pool.get().unwrap();
            let note = notes::create(&conn, &notes::NewNote { at: 1, ..Default::default() }).unwrap();
            assert!(note.visible);
        }
        checkpoint_passive(&pool);
        let conn = pool.get().unwrap();
        let visible = notes::visible_windows(&conn).unwrap();
        assert_eq!(visible.len(), 1);
    }
}
