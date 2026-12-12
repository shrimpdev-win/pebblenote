//! Validation-only command timing. Never records query contents or error messages.
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use r2d2_sqlite::rusqlite::Connection;
use serde_json::json;

use crate::db::Pool;
use crate::error::AppResult;

static NEXT_REQUEST: AtomicU64 = AtomicU64::new(1);

/// The pool and SQL intervals exclude trace recording. Total command time includes
/// the observer; IPC dispatch, response serialization and renderer work are outside
/// this span. Entry/checkout/return events also retain record()'s QPC timestamps.
pub fn observe<T>(
    pool: &Pool,
    command: &'static str,
    query_lengths: Option<(usize, usize)>,
    action: impl FnOnce(&Connection) -> AppResult<T>,
    row_count: impl FnOnce(&T) -> usize,
) -> AppResult<T> {
    let started = Instant::now();
    let request = NEXT_REQUEST.fetch_add(1, Ordering::Relaxed);
    super::record("db_command_entry", json!({
        "requestId": request, "command": command,
        "queryBytes": query_lengths.map(|lengths| lengths.0),
        "queryCharacters": query_lengths.map(|lengths| lengths.1),
    }));
    let before = pool.state();
    let checkout = Instant::now();
    let connection = pool.get();
    let pool_wait_ns = checkout.elapsed().as_nanos() as u64;
    let after = pool.state();
    super::record("db_pool_result", json!({
        "requestId": request, "command": command,
        "outcome": if connection.is_ok() { "ok" } else { "error" },
        "poolWaitNs": pool_wait_ns,
        "connectionsBefore": before.connections, "idleBefore": before.idle_connections,
        "connectionsAfter": after.connections, "idleAfter": after.idle_connections,
    }));
    let connection = match connection {
        Ok(connection) => connection,
        Err(error) => {
            super::record("db_command_return", json!({
                "requestId": request, "command": command, "outcome": "error",
                "errorStage": "pool", "poolWaitNs": pool_wait_ns, "sqlNs": null,
                "totalNs": started.elapsed().as_nanos() as u64, "returnedRows": null,
            }));
            return Err(error.into());
        }
    };
    let sql = Instant::now();
    let result = action(&connection);
    let sql_ns = sql.elapsed().as_nanos() as u64;
    let rows = result.as_ref().ok().map(row_count);
    super::record("db_command_return", json!({
        "requestId": request, "command": command,
        "outcome": if result.is_ok() { "ok" } else { "error" },
        "errorStage": if result.is_err() { Some("query") } else { None },
        "poolWaitNs": pool_wait_ns, "sqlNs": sql_ns,
        "totalNs": started.elapsed().as_nanos() as u64, "returnedRows": rows,
    }));
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::AppError;
    use r2d2_sqlite::SqliteConnectionManager;
    use serde_json::Value;
    use std::time::Duration;

    fn pool() -> Pool {
        Pool::builder().max_size(1).min_idle(Some(1))
            .connection_timeout(Duration::from_millis(10))
            .build(SqliteConnectionManager::memory()).unwrap()
    }

    fn events(command: &str) -> Vec<Value> {
        let events: Vec<_> = super::super::TRACE.lock().unwrap().iter()
            .filter(|event| event["details"]["command"] == command).cloned().collect();
        assert_eq!(events.len(), 3);
        assert_eq!(events[0]["event"], "db_command_entry");
        assert_eq!(events[1]["event"], "db_pool_result");
        assert_eq!(events[2]["event"], "db_command_return");
        let id = events[0]["details"]["requestId"].as_u64().unwrap();
        assert!(id > 0);
        for event in &events {
            assert_eq!(event["details"]["requestId"], id);
            assert!(event["qpcFrequency"].as_i64().unwrap() > 0);
            assert!(event["qpcTicks"].as_i64().unwrap() > 0);
        }
        assert!(events.windows(2).all(|pair|
            pair[0]["monotonicNs"].as_u64() <= pair[1]["monotonicNs"].as_u64()));
        events
    }

    #[test]
    fn preserves_rows_and_records_only_lengths() {
        let pool = pool();
        let result = observe(&pool, "trace_test_rows", Some((6, 2)),
            |conn| Ok(vec![conn.query_row("SELECT 42", [], |row| row.get::<_, i64>(0))?]), Vec::len).unwrap();
        assert_eq!(result, vec![42]);
        let events = events("trace_test_rows");
        assert_eq!(events[0]["details"]["queryBytes"], 6);
        assert_eq!(events[0]["details"]["queryCharacters"], 2);
        assert!(events[0]["details"].get("query").is_none());
        assert_eq!(events[2]["details"]["returnedRows"], 1);
        assert_eq!(events[2]["details"]["outcome"], "ok");
        let details = &events[2]["details"];
        assert!(details["totalNs"].as_u64().unwrap() >=
            details["poolWaitNs"].as_u64().unwrap() + details["sqlNs"].as_u64().unwrap());
    }

    #[test]
    fn preserves_query_errors_without_recording_their_contents() {
        let pool = pool();
        let result: AppResult<Vec<i64>> = observe(&pool, "trace_test_query_error", None,
            |_| Err(AppError::Other("private query sentinel".into())), Vec::len);
        assert!(matches!(result, Err(AppError::Other(ref message)) if message == "private query sentinel"));
        let events = events("trace_test_query_error");
        assert_eq!(events[2]["details"]["errorStage"], "query");
        assert!(events[2]["details"]["returnedRows"].is_null());
        assert!(!serde_json::to_string(&events).unwrap().contains("private query sentinel"));
    }

    #[test]
    fn records_pool_errors_and_never_runs_the_query() {
        let pool = pool();
        let _held_connection = pool.get().unwrap();
        let result: AppResult<Vec<i64>> = observe(&pool, "trace_test_pool_error", None,
            |_| panic!("query must not run without a connection"), Vec::len);
        assert!(matches!(result, Err(AppError::Pool(_))));
        let events = events("trace_test_pool_error");
        assert_eq!(events[1]["details"]["outcome"], "error");
        assert_eq!(events[2]["details"]["errorStage"], "pool");
        assert!(events[2]["details"]["sqlNs"].is_null());
        assert!(events[2]["details"]["returnedRows"].is_null());
    }
}
