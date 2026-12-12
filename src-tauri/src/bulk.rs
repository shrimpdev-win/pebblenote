//! Batch actions preserve per-note save handshakes and report partial failures.
use crate::{
    db::{clips, notes},
    error::{AppError, AppResult},
    state::AppState,
};
use r2d2_sqlite::rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NoteAction {
    Show,
    Hide,
    Trash,
    Restore,
    Purge,
}

#[derive(Serialize, Default)]
pub struct BatchResult {
    completed: Vec<i64>,
    failed: Vec<BatchFailure>,
}
#[derive(Serialize)]
struct BatchFailure {
    id: i64,
    error: String,
}

fn unique_ids(ids: Vec<i64>) -> AppResult<Vec<i64>> {
    if ids.iter().any(|id| *id <= 0) {
        return Err(AppError::Other("invalid selection".into()));
    }
    let mut seen = HashSet::new();
    Ok(ids.into_iter().filter(|id| seen.insert(*id)).collect())
}

fn collect_results(ids: Vec<i64>, mut apply: impl FnMut(i64) -> AppResult<()>) -> BatchResult {
    let mut result = BatchResult::default();
    for id in ids {
        match apply(id) {
            Ok(()) => result.completed.push(id),
            Err(error) => result.failed.push(BatchFailure {
                id,
                error: error.to_string(),
            }),
        }
    }
    result
}

#[tauri::command]
pub async fn clips_pin_many(
    app: AppHandle,
    state: State<'_, AppState>,
    ids: Vec<i64>,
    pinned: bool,
) -> AppResult<()> {
    let ids = unique_ids(ids)?;
    let _storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    clips::set_pinned_many(&*state.pool.get()?, &ids, pinned)?;
    let _ = app.emit("clip://updated", serde_json::json!({ "ids": ids }));
    Ok(())
}

/// The confirmation captures exact IDs across all pages and searches. Notes moved
/// to trash after this snapshot are never included in the confirmed deletion.
#[tauri::command(async)]
pub fn notes_trash_ids(state: State<'_, AppState>) -> AppResult<Vec<i64>> {
    trash_ids(&*state.pool.get()?)
}

fn trash_ids(conn: &r2d2_sqlite::rusqlite::Connection) -> AppResult<Vec<i64>> {
    Ok(conn
        .prepare("SELECT id FROM notes WHERE deleted_at IS NOT NULL ORDER BY id")?
        .query_map([], |row| row.get(0))?
        .collect::<Result<Vec<_>, _>>()?)
}

fn check_state(
    conn: &r2d2_sqlite::rusqlite::Connection,
    id: i64,
    action: NoteAction,
) -> AppResult<()> {
    let trashed: bool = conn
        .query_row(
            "SELECT deleted_at IS NOT NULL FROM notes WHERE id = ?1",
            [id],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(|| AppError::Other(crate::i18n::t("err.noteNotFound")))?;
    let requires_trash = matches!(action, NoteAction::Restore | NoteAction::Purge);
    if trashed != requires_trash {
        return Err(AppError::Other(crate::i18n::t("err.noteNotFound")));
    }
    Ok(())
}

#[tauri::command]
pub async fn notes_bulk(
    app: AppHandle,
    ids: Vec<i64>,
    action: NoteAction,
) -> AppResult<BatchResult> {
    let ids = unique_ids(ids)?;
    if ids.is_empty() {
        return Ok(BatchResult::default());
    }
    // All selected editors must save before the first hide/trash is applied.
    let guard = if matches!(action, NoteAction::Hide | NoteAction::Trash) {
        Some(crate::lifecycle::flush_many(&app, &ids).await?)
    } else {
        None
    };
    let state = app.state::<AppState>();
    let result = if matches!(action, NoteAction::Show) {
        collect_results(ids, |id| crate::stickies::show_active(&app, id))
    } else {
        let _storage = crate::storage::lock();
        if guard.is_none() {
            crate::lifecycle::ensure_available()?;
        }
        collect_results(ids, |id| {
            let conn = state.pool.get()?;
            check_state(&conn, id, action)?;
            match action {
                NoteAction::Hide => {
                    drop(conn);
                    crate::stickies::hide(&app, id)
                }
                NoteAction::Trash => {
                    drop(conn);
                    crate::stickies::trash(&app, id)
                }
                NoteAction::Restore => notes::restore(&conn, id),
                NoteAction::Purge => crate::drafts::purge_note(&conn, &state.paths, id),
                NoteAction::Show => unreachable!(),
            }
        })
    };
    // Include failures: a window close or draft cleanup can fail after a DB write.
    let _ = app.emit("note://changed", serde_json::json!({ "id": 0 }));
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use r2d2_sqlite::rusqlite::Connection;

    #[test]
    fn selection_is_deduplicated_in_order_and_failures_are_reported_per_note() {
        assert_eq!(unique_ids(vec![3, 1, 3, 2]).unwrap(), [3, 1, 2]);
        assert!(unique_ids(vec![1, 0]).is_err());
        let result = collect_results(vec![1, 2, 3], |id| {
            if id == 2 {
                Err(AppError::Other("save failed".into()))
            } else {
                Ok(())
            }
        });
        assert_eq!(result.completed, [1, 3]);
        assert_eq!(result.failed[0].id, 2);
        assert_eq!(result.failed[0].error, "save failed");
    }

    #[test]
    fn trash_snapshot_covers_all_pages_and_never_includes_newly_trashed_or_restored_notes() {
        let mut conn = Connection::open_in_memory().unwrap();
        crate::db::migrations::run(&mut conn).unwrap();
        for _ in 0..125 {
            let note = notes::create(&conn, &notes::NewNote::default()).unwrap();
            notes::trash(&conn, note.id, 10).unwrap();
        }
        let active = notes::create(&conn, &notes::NewNote::default()).unwrap();
        let confirmed = trash_ids(&conn).unwrap();
        assert_eq!(confirmed.len(), 125);
        notes::trash(&conn, active.id, 20).unwrap();
        notes::restore(&conn, confirmed[0]).unwrap();
        let result = collect_results(confirmed.clone(), |id| {
            check_state(&conn, id, NoteAction::Purge)?;
            notes::purge(&conn, id)
        });
        assert_eq!(result.completed.len(), 124);
        assert_eq!(result.failed[0].id, confirmed[0]);
        assert_eq!(trash_ids(&conn).unwrap(), [active.id]);
        assert!(
            notes::get(&conn, confirmed[0])
                .unwrap()
                .unwrap()
                .deleted_at
                .is_none()
        );
    }
}
