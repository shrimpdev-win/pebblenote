//! Cached UI state; OS work never holds storage and at most one worker can run.
use crate::{
    db,
    error::AppResult,
    msix,
};
use serde::Serialize;
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;
use tauri::{Emitter, Manager};
use tauri_plugin_autostart::ManagerExt;

#[cfg(windows)]
const TASK_ID: &str = "PebbleNoteStartup";
const CALL_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub autostart: Option<bool>,
    pub autostart_error: Option<String>,
    pub autostart_busy: bool,
    pub autostart_revision: u64,
}
#[derive(Default)]
struct Flight {
    status: Status,
    request: u64,
}
#[derive(Clone, Default)]
pub(crate) struct Controller(Arc<Mutex<Flight>>);
impl Controller {
    fn snapshot(&self) -> Status {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .status
            .clone()
    }
    fn begin(&self) -> Option<u64> {
        let mut f = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if f.status.autostart_busy {
            return None;
        }
        f.request += 1;
        f.status.autostart_busy = true;
        f.status.autostart_error = None;
        f.status.autostart_revision += 1;
        Some(f.request)
    }
    fn timeout(&self, request: u64) -> Status {
        let mut f = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if f.request == request && f.status.autostart_busy {
            // Unknown outcome, not cancellation. Only real completion releases the gate.
            f.status.autostart = None;
            f.status.autostart_error = Some("timeout".into());
            f.status.autostart_revision += 1;
        }
        f.status.clone()
    }
    fn finish(&self, request: u64, outcome: Outcome) -> Status {
        let mut f = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if f.request == request && f.status.autostart_busy {
            f.status.autostart = outcome.enabled;
            f.status.autostart_error = outcome.error.map(str::to_string);
            f.status.autostart_busy = false;
            f.status.autostart_revision += 1;
        }
        f.status.clone()
    }
}
#[derive(Debug)]
struct Failure {
    code: &'static str,
    detail: String,
}
impl Failure {
    fn unavailable(error: impl std::fmt::Display) -> Self {
        Self {
            code: "unavailable",
            detail: error.to_string(),
        }
    }
}
struct Outcome {
    enabled: Option<bool>,
    error: Option<&'static str>,
}
impl Outcome {
    fn failure(enabled: Option<bool>, failure: Failure) -> Self {
        log::warn!("autostart {}: {}", failure.code, failure.detail);
        Self {
            enabled,
            error: Some(failure.code),
        }
    }
}

#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TaskState {
    Disabled,
    DisabledByUser,
    Enabled,
    DisabledByPolicy,
    EnabledByPolicy,
}
#[cfg(any(windows, test))]
impl TaskState {
    fn from_raw(value: i32) -> Result<Self, Failure> {
        match value {
            0 => Ok(Self::Disabled),
            1 => Ok(Self::DisabledByUser),
            2 => Ok(Self::Enabled),
            3 => Ok(Self::DisabledByPolicy),
            4 => Ok(Self::EnabledByPolicy),
            _ => Err(Failure::unavailable(format!(
                "Unknown startup task state: {value}"
            ))),
        }
    }
    fn enabled(self) -> bool {
        matches!(self, Self::Enabled | Self::EnabledByPolicy)
    }
    fn needs_change(self, requested: bool) -> Result<bool, Failure> {
        if self.enabled() == requested {
            return Ok(false);
        }
        match self {
            Self::DisabledByUser => Err(Failure {
                code: "disabledByUser",
                detail: "Windows user disabled startup".into(),
            }),
            Self::DisabledByPolicy | Self::EnabledByPolicy => Err(Failure {
                code: "policy",
                detail: "Windows policy controls startup".into(),
            }),
            _ => Ok(true),
        }
    }
}
trait Backend {
    fn read(&mut self) -> Result<bool, Failure>;
    fn write(&mut self, enabled: bool) -> Result<(), Failure>;
}
#[cfg(windows)]
struct Apartment;
#[cfg(windows)]
impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe {
            windows::Win32::System::WinRT::RoUninitialize();
        }
    }
}
struct NativeBackend {
    app: tauri::AppHandle,
    #[cfg(windows)]
    task: Option<windows::ApplicationModel::StartupTask>,
    // Fields drop in declaration order: task before its WinRT apartment.
    #[cfg(windows)]
    _apartment: Option<Apartment>,
}
impl NativeBackend {
    fn new(app: tauri::AppHandle) -> Result<Self, Failure> {
        #[cfg(windows)]
        {
            use windows::{
                ApplicationModel::StartupTask,
                Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize},
            };
            let (task, apartment) = if msix::is_packaged().map_err(Failure::unavailable)? {
                // Runs only on the single dedicated worker, never Tauri's STA UI thread.
                unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.map_err(Failure::unavailable)?;
                let apartment = Apartment;
                let task = StartupTask::GetAsync(&TASK_ID.into())
                    .map_err(Failure::unavailable)?
                    .join()
                    .map_err(Failure::unavailable)?;
                (Some(task), Some(apartment))
            } else {
                (None, None)
            };
            Ok(Self {
                app,
                task,
                _apartment: apartment,
            })
        }
        #[cfg(not(windows))]
        {
            Ok(Self { app })
        }
    }
}
impl Backend for NativeBackend {
    fn read(&mut self) -> Result<bool, Failure> {
        #[cfg(windows)]
        if let Some(task) = &self.task {
            return TaskState::from_raw(task.State().map_err(Failure::unavailable)?.0)
                .map(TaskState::enabled);
        }
        // Never invent an off state: rollback requires a real previous OS value.
        self.app.autolaunch().is_enabled().map_err(Failure::unavailable)
    }
    fn write(&mut self, enabled: bool) -> Result<(), Failure> {
        #[cfg(windows)]
        if let Some(task) = &self.task {
            let state = TaskState::from_raw(task.State().map_err(Failure::unavailable)?.0)?;
            if state.needs_change(enabled)? {
                if enabled {
                    let applied = task
                        .RequestEnableAsync()
                        .map_err(Failure::unavailable)?
                        .join()
                        .map_err(Failure::unavailable)?;
                    if TaskState::from_raw(applied.0)?.needs_change(enabled)? {
                        return Err(Failure {
                            code: "changeFailed",
                            detail: "Windows did not enable startup".into(),
                        });
                    }
                } else {
                    task.Disable().map_err(Failure::unavailable)?;
                }
            }
            return Ok(());
        }
        let launcher = self.app.autolaunch();
        let result = if enabled {
            launcher.enable()
        } else {
            launcher.disable()
        };
        result.map_err(|e| Failure {
            code: "changeFailed",
            detail: e.to_string(),
        })
    }
}
fn rollback(backend: &mut impl Backend, before: bool, failure: Failure) -> Outcome {
    let restored = backend.write(before);
    match backend.read() {
        Ok(value) if value == before => Outcome::failure(Some(value), failure),
        other => Outcome::failure(
            other.ok(),
            Failure {
                code: "rollbackFailed",
                detail: format!(
                    "{}; rollback result: {}",
                    failure.detail,
                    restored
                        .err()
                        .map(|e| e.detail)
                        .unwrap_or_else(|| "readback mismatch".into())
                ),
            },
        ),
    }
}
/// OS calls surround the short persistence callback; no transaction spans OS work.
fn change(
    backend: &mut impl Backend,
    requested: bool,
    persist: impl FnOnce(bool) -> AppResult<()>,
) -> Outcome {
    let before = match backend.read() {
        Ok(value) => value,
        Err(error) => return Outcome::failure(None, error),
    };
    if let Err(error) = backend.write(requested) {
        // Registry APIs can fail after partially changing state; read back first.
        return match backend.read() {
            Ok(actual) if actual == before => Outcome::failure(Some(actual), error),
            _ => rollback(backend, before, error),
        };
    }
    let actual = match backend.read() {
        Ok(value) if value == requested => value,
        other => {
            return rollback(
                backend,
                before,
                Failure {
                    code: "changeFailed",
                    detail: other
                        .err()
                        .map(|e| e.detail)
                        .unwrap_or_else(|| "OS readback mismatch".into()),
                },
            );
        }
    };
    if let Err(error) = persist(actual) {
        return rollback(
            backend,
            before,
            Failure {
                code: "saveFailed",
                detail: error.to_string(),
            },
        );
    }
    Outcome {
        enabled: Some(actual),
        error: None,
    }
}
fn operate(app: &tauri::AppHandle, requested: Option<bool>) -> Outcome {
    if requested.is_some() && crate::lifecycle::ensure_available().is_err() {
        return Outcome::failure(
            None,
            Failure {
                code: "busy",
                detail: "Profile is closing or restoring".into(),
            },
        );
    }
    let mut backend = match NativeBackend::new(app.clone()) {
        Ok(backend) => backend,
        Err(error) => return Outcome::failure(None, error),
    };
    match requested {
        None => match backend.read() {
            Ok(value) => Outcome {
                enabled: Some(value),
                error: None,
            },
            Err(error) => Outcome::failure(None, error),
        },
        Some(enabled) => change(&mut backend, enabled, |actual| {
            let _storage = crate::storage::lock();
            // Successful restore/quit remains frozen until process exit. Late OS
            // completions cannot publish settings into that profile transition.
            crate::lifecycle::ensure_available()?;
            let state = app.state::<crate::state::AppState>();
            let mut conn = state.pool.get_timeout(Duration::from_millis(500))?;
            let tx = conn.transaction()?;
            db::settings::set(&tx, db::settings::AUTOSTART, &actual)?;
            tx.commit()?;
            Ok(())
        }),
    }
}
fn emit(app: &tauri::AppHandle, status: &Status) {
    let _ = app.emit("autostart://changed", status);
}
fn wait_result(
    controller: &Controller,
    request: u64,
    receiver: mpsc::Receiver<()>,
    timeout: Duration,
) -> Status {
    match receiver.recv_timeout(timeout) {
        Ok(()) => controller.snapshot(),
        Err(mpsc::RecvTimeoutError::Timeout) => controller.timeout(request),
        Err(mpsc::RecvTimeoutError::Disconnected) => controller.finish(
            request,
            Outcome::failure(None, Failure::unavailable("Startup worker disconnected")),
        ),
    }
}
async fn request(app: tauri::AppHandle, requested: Option<bool>) -> Status {
    let controller = app.state::<Controller>().inner().clone();
    let Some(request) = controller.begin() else {
        return controller.snapshot();
    };
    emit(&app, &controller.snapshot());
    let (sender, receiver) = mpsc::channel();
    let worker_controller = controller.clone();
    let worker_app = app.clone();
    let spawned = std::thread::Builder::new()
        .name("pebblenote-startup-task".into())
        .spawn(move || {
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                operate(&worker_app, requested)
            }))
            .unwrap_or_else(|_| {
                Outcome::failure(None, Failure::unavailable("Startup worker panicked"))
            });
            let status = worker_controller.finish(request, outcome);
            // Sent even after caller timeout, restoring actual OS state and controls.
            emit(&worker_app, &status);
            let _ = sender.send(());
        });
    if let Err(error) = spawned {
        let status =
            controller.finish(request, Outcome::failure(None, Failure::unavailable(error)));
        emit(&app, &status);
        return status;
    }
    let waiter = controller.clone();
    let status = tauri::async_runtime::spawn_blocking(move || {
        wait_result(&waiter, request, receiver, CALL_TIMEOUT)
    })
    .await
    .unwrap_or_else(|_| controller.timeout(request));
    emit(&app, &status);
    status
}
pub(crate) fn snapshot(app: &tauri::AppHandle) -> Status {
    app.try_state::<Controller>()
        .map(|state| state.snapshot())
        .unwrap_or_default()
}
pub(crate) async fn refresh(app: tauri::AppHandle) -> Status {
    request(app, None).await
}
pub(crate) async fn set_enabled(app: tauri::AppHandle, enabled: bool) -> Status {
    request(app, Some(enabled)).await
}
pub(crate) fn refresh_in_background(app: &tauri::AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        refresh(app).await;
    });
}
/// Launch at login is chosen on the welcome screen of the first run (PRD-0.2 C-01), so
/// startup itself never registers anything and an OS failure cannot abort it (A-06).
pub(crate) fn initialize(app: &tauri::AppHandle) {
    app.manage(Controller::default());
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::AppError;
    #[test]
    fn task_states_respect_user_policy_and_reject_unknown_values() {
        for (raw, enabled) in [(0, false), (1, false), (2, true), (3, false), (4, true)] {
            assert_eq!(TaskState::from_raw(raw).unwrap().enabled(), enabled);
        }
        assert!(TaskState::from_raw(5).is_err());
        assert!(TaskState::Disabled.needs_change(true).unwrap());
        assert!(TaskState::Enabled.needs_change(false).unwrap());
        for state in [TaskState::DisabledByUser, TaskState::DisabledByPolicy] {
            assert!(state.needs_change(true).is_err());
            assert!(!state.needs_change(false).unwrap());
        }
        assert!(TaskState::EnabledByPolicy.needs_change(false).is_err());
        assert!(!TaskState::EnabledByPolicy.needs_change(true).unwrap());
    }
    #[test]
    fn timeout_keeps_single_flight_until_real_completion_and_readback() {
        let c = Controller::default();
        let id = c.begin().unwrap();
        let (_sender, receiver) = mpsc::channel();
        let timed_out = wait_result(&c, id, receiver, Duration::from_millis(1));
        assert_eq!(timed_out.autostart, None);
        assert_eq!(timed_out.autostart_error.as_deref(), Some("timeout"));
        assert!(timed_out.autostart_busy);
        for _ in 0..50 {
            assert!(c.begin().is_none());
        }
        let done = c.finish(
            id,
            Outcome {
                enabled: Some(true),
                error: None,
            },
        );
        assert_eq!(done.autostart, Some(true));
        assert!(!done.autostart_busy);
        assert!(done.autostart_revision > timed_out.autostart_revision);
        assert!(c.begin().is_some());
        let current = c.snapshot();
        assert_eq!(c.timeout(id).autostart_revision, current.autostart_revision);
        assert_eq!(
            c.finish(
                id,
                Outcome {
                    enabled: None,
                    error: Some("unavailable")
                }
            )
            .autostart_revision,
            current.autostart_revision
        );
    }
    #[test]
    fn failed_worker_returns_unknown_without_poisoning_future_queries() {
        let c = Controller::default();
        let id = c.begin().unwrap();
        let (sender, receiver) = mpsc::channel();
        drop(sender);
        let failed = wait_result(&c, id, receiver, Duration::from_millis(1));
        assert_eq!(failed.autostart, None);
        assert_eq!(failed.autostart_error.as_deref(), Some("unavailable"));
        assert!(!failed.autostart_busy);
        assert!(c.begin().is_some());
    }
    struct FakeBackend {
        value: bool,
        writes: Vec<bool>,
        rollback_fails: bool,
        read_fails: bool,
    }
    impl Backend for FakeBackend {
        fn read(&mut self) -> Result<bool, Failure> {
            if self.read_fails {
                Err(Failure::unavailable("injected query failure"))
            } else {
                Ok(self.value)
            }
        }
        fn write(&mut self, enabled: bool) -> Result<(), Failure> {
            self.writes.push(enabled);
            if self.rollback_fails && !enabled {
                return Err(Failure::unavailable("injected rollback failure"));
            }
            self.value = enabled;
            Ok(())
        }
    }
    fn backend() -> FakeBackend {
        FakeBackend {
            value: false,
            writes: vec![],
            rollback_fails: false,
            read_fails: false,
        }
    }
    #[test]
    fn failed_database_commit_restores_os_and_retains_database_value() {
        let mut b = backend();
        let mut conn = r2d2_sqlite::rusqlite::Connection::open_in_memory().unwrap();
        db::migrations::run(&mut conn).unwrap();
        db::settings::set(&conn, db::settings::AUTOSTART, &false).unwrap();
        let result = change(&mut b, true, |actual| {
            let tx = conn.transaction()?;
            db::settings::set(&tx, db::settings::AUTOSTART, &actual)?;
            Err(AppError::Other("injected commit failure".into()))
        });
        assert_eq!(result.enabled, Some(false));
        assert_eq!(result.error, Some("saveFailed"));
        assert_eq!(b.writes, [true, false]);
        assert_eq!(
            db::settings::get::<bool>(&conn, db::settings::AUTOSTART).unwrap(),
            Some(false)
        );
    }
    #[test]
    fn rollback_failure_reports_actual_os_state_instead_of_saved_preference() {
        let mut b = backend();
        b.rollback_fails = true;
        let result = change(&mut b, true, |_| {
            Err(AppError::Other("frozen profile".into()))
        });
        assert_eq!(result.enabled, Some(true));
        assert_eq!(result.error, Some("rollbackFailed"));
        assert_eq!(b.writes, [true, false]);
    }
    #[test]
    fn unknown_os_state_cannot_mutate_or_persist_guessed_value() {
        let mut b = backend();
        b.read_fails = true;
        let result = change(&mut b, true, |_| panic!("must not write DB"));
        assert_eq!(result.enabled, None);
        assert_eq!(result.error, Some("unavailable"));
        assert!(b.writes.is_empty());
    }
}
