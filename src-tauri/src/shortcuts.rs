use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex, mpsc};

use r2d2_sqlite::rusqlite::Connection;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

use crate::db::settings;
use crate::error::{AppError, AppResult};
use crate::i18n::{t, tf};
use crate::state::AppState;
use crate::{flyout, tray};

/// User-configurable global shortcut actions (PRD §4, F6-2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    Flyout,
    NewNote,
    ToggleNotes,
}

impl Action {
    pub const ALL: [Action; 3] = [Action::Flyout, Action::NewNote, Action::ToggleNotes];

    fn index(self) -> usize {
        match self {
            Self::Flyout => 0,
            Self::NewNote => 1,
            Self::ToggleNotes => 2,
        }
    }

    fn setting_key(self) -> &'static str {
        match self {
            Action::Flyout => "shortcut.flyout",
            Action::NewNote => "shortcut.newNote",
            Action::ToggleNotes => "shortcut.toggleNotes",
        }
    }

    fn default_accelerator(self) -> &'static str {
        match self {
            Action::Flyout => "Ctrl+Shift+V",
            Action::NewNote => "Ctrl+Shift+N",
            Action::ToggleNotes => "Ctrl+Shift+H",
        }
    }

    fn run(self, app: &AppHandle) {
        match self {
            Action::Flyout => flyout::toggle(app),
            Action::NewNote => crate::stickies::spawn_new(app),
            Action::ToggleNotes => crate::stickies::spawn_toggle_all(app),
        }
    }
}

pub fn current(app: &AppHandle, action: Action) -> AppResult<String> {
    let conn = app.state::<AppState>().pool.get()?;
    settings::get_or(&conn, action.setting_key(), action.default_accelerator().to_string())
}

fn parse(accelerator: &str) -> AppResult<Shortcut> {
    accelerator
        .parse::<Shortcut>()
        .map_err(|e| AppError::Other(tf("err.shortcutFormat", &[("acc", &accelerator), ("e", &e)])))
}

#[derive(Clone)]
struct Binding {
    action: Action,
    accelerator: String,
    shortcut: Shortcut,
}

#[derive(Clone, Default)]
struct Registrations {
    // Keep failed-to-remove registrations so a later retry can clean them up.
    known: BTreeMap<u32, Binding>,
    approved: [Option<u32>; 3],
    suspended: bool,
    // Only values read from the database or successfully committed by set(), never a draft.
    last_saved: Option<[String; 3]>,
}

/// The small adapter lets failure tests use actual SQLite writes without registering OS keys.
trait Backend {
    fn register(&mut self, binding: &Binding) -> AppResult<()>;
    fn unregister(&mut self, binding: &Binding) -> AppResult<()>;
    fn save(&mut self, action: Action, accelerator: &str) -> AppResult<()>;
    fn gate(&mut self, state: &Registrations);
    fn display(&mut self, action: Action, accelerator: Option<&str>);
}

fn combined(primary: AppError, recovery: Vec<String>) -> AppError {
    if recovery.is_empty() {
        primary
    } else {
        AppError::Other(tf("err.shortcutRecovery", &[("e", &primary), ("recovery", &recovery.join("; "))]))
    }
}

fn errors_result(errors: Vec<String>) -> AppResult<()> {
    if errors.is_empty() { Ok(()) } else { Err(AppError::Other(errors.join("; "))) }
}

impl Registrations {
    fn display(&self, backend: &mut impl Backend) {
        backend.gate(self);
        for action in Action::ALL {
            let binding = self.approved[action.index()].and_then(|id| self.known.get(&id));
            let accelerator = binding.filter(|b| !self.suspended && b.action == action).map(|b| b.accelerator.as_str());
            backend.display(action, accelerator);
        }
    }

    fn remove(&mut self, backend: &mut impl Backend, id: u32) -> AppResult<()> {
        let Some(binding) = self.known.get(&id) else { return Ok(()) };
        // The plugin removes its own entry only AFTER a successful per-key OS removal.
        // unregister_all instead takes the entire map before the OS call; never use it here.
        backend.unregister(binding)?;
        self.known.remove(&id);
        for approved in &mut self.approved {
            if *approved == Some(id) { *approved = None; }
        }
        backend.gate(self);
        Ok(())
    }

    fn ensure(&mut self, backend: &mut impl Backend, action: Action, accelerator: &str) -> AppResult<u32> {
        let shortcut = parse(accelerator)?;
        let id = shortcut.id();
        if let Some(existing) = self.known.get(&id) {
            if existing.action == action { return Ok(id); }
            // An unapproved leftover may occupy a key now requested by another action.
            if self.approved.contains(&Some(id)) {
                return Err(AppError::Other(tf("err.shortcutDuplicate", &[("acc", &accelerator)])));
            }
            self.remove(backend, id)?;
        }
        let binding = Binding { action, accelerator: accelerator.to_string(), shortcut };
        backend.register(&binding)?;
        self.known.insert(id, binding);
        Ok(id)
    }

    fn restore_action(&mut self, backend: &mut impl Backend, action: Action, old: &str) -> Vec<String> {
        self.approved[action.index()] = None;
        backend.gate(self);
        let old_trimmed = old.trim();
        let old_id = if old_trimmed.is_empty() {
            None
        } else {
            parse(old_trimmed).ok().map(|s| s.id())
        };
        let remove: Vec<_> = self.known.iter().filter(|(id, b)| b.action == action && Some(**id) != old_id).map(|(id, _)| *id).collect();
        let mut errors = Vec::new();
        for id in remove {
            if let Err(e) = self.remove(backend, id) { errors.push(e.to_string()); }
        }
        if !old_trimmed.is_empty() {
            match self.ensure(backend, action, old_trimmed) {
                Ok(id) => self.approved[action.index()] = Some(id),
                Err(e) => errors.push(e.to_string()),
            }
        }
        self.display(backend);
        errors
    }

    fn set(&mut self, backend: &mut impl Backend, saved: &[String; 3], action: Action, accelerator: &str) -> AppResult<String> {
        let normalized = accelerator.trim();
        let old = &saved[action.index()];
        if normalized.is_empty() {
            self.last_saved = Some(saved.clone());
            let result = (|| {
                self.approved[action.index()] = None;
                backend.gate(self);
                let remove: Vec<_> = self.known.iter().filter(|(_, b)| b.action == action).map(|(id, _)| *id).collect();
                for id in remove { self.remove(backend, id)?; }
                if !old.is_empty() { backend.save(action, "")?; }
                let mut committed_saved = saved.clone();
                committed_saved[action.index()] = String::new();
                self.last_saved = Some(committed_saved);
                self.display(backend);
                Ok(String::new())
            })();
            return result.map_err(|e| combined(e, self.restore_action(backend, action, old)));
        }
        let new = parse(normalized)?;
        for other in Action::ALL.into_iter().filter(|a| *a != action) {
            let other_saved = saved[other.index()].trim();
            if !other_saved.is_empty() && parse(other_saved).is_ok_and(|s| s == new) {
                return Err(AppError::Other(tf("err.shortcutDuplicate", &[("acc", &normalized)])));
            }
        }
        self.last_saved = Some(saved.clone());
        // Reserve the new key before releasing the old one. Its callback is still unapproved.
        let result = (|| {
            let new_id = self.ensure(backend, action, normalized)?;
            self.approved[action.index()] = None;
            backend.gate(self);
            let remove: Vec<_> = self.known.iter().filter(|(id, b)| b.action == action && **id != new_id).map(|(id, _)| *id).collect();
            for id in remove { self.remove(backend, id)?; }
            let same = !old.trim().is_empty() && parse(old).is_ok_and(|s| s == new);
            // A same-value retry still repairs missing native registration. Keep stored spelling.
            let committed = if same { old.as_str() } else { normalized };
            if !same { backend.save(action, committed)?; }
            let mut committed_saved = saved.clone();
            committed_saved[action.index()] = committed.to_string();
            self.last_saved = Some(committed_saved);
            self.approved[action.index()] = Some(new_id);
            if let Some(binding) = self.known.get_mut(&new_id) {
                binding.accelerator = committed.to_string();
            }
            self.display(backend);
            Ok(committed.to_string())
        })();
        result.map_err(|e| combined(e, self.restore_action(backend, action, old)))
    }

    /// Reconcile with the database even when not suspended, so retry repairs partial failures.
    fn resume(&mut self, backend: &mut impl Backend, saved: &[String; 3]) -> AppResult<()> {
        self.last_saved = Some(saved.clone());
        self.suspended = true;
        self.approved = [None; 3];
        backend.gate(self);
        let mut errors = Vec::new();
        let mut desired = BTreeMap::new();
        for action in Action::ALL {
            let acc = saved[action.index()].trim();
            if acc.is_empty() {
                continue;
            }
            match parse(acc) {
                Ok(key) if !desired.contains_key(&key.id()) => { desired.insert(key.id(), action); }
                Ok(_) => errors.push(tf("err.shortcutDuplicate", &[("acc", &saved[action.index()])])),
                Err(e) => errors.push(e.to_string()),
            }
        }
        let remove: Vec<_> = self.known.iter().filter(|(id, b)| desired.get(*id) != Some(&b.action)).map(|(id, _)| *id).collect();
        for id in remove {
            if let Err(e) = self.remove(backend, id) { errors.push(e.to_string()); }
        }
        for action in Action::ALL {
            if !desired.values().any(|a| *a == action) { continue; }
            match self.ensure(backend, action, saved[action.index()].trim()) {
                Ok(id) => self.approved[action.index()] = Some(id),
                Err(e) => errors.push(e.to_string()),
            }
        }
        self.suspended = false;
        self.display(backend);
        errors_result(errors)
    }

    fn suspend(&mut self, backend: &mut impl Backend, saved: &[String; 3]) -> AppResult<()> {
        self.last_saved = Some(saved.clone());
        let was_suspended = self.suspended;
        self.suspended = true;
        backend.gate(self);
        let mut errors = Vec::new();
        for id in self.known.keys().copied().collect::<Vec<_>>() {
            if let Err(e) = self.remove(backend, id) { errors.push(e.to_string()); }
        }
        self.display(backend);
        match errors_result(errors) {
            Ok(()) => Ok(()),
            Err(e) => {
                // Failed recording must not silently disable the other working shortcuts.
                let recovery = if was_suspended { Vec::new() } else { self.resume(backend, saved).err().map(|e| e.to_string()).into_iter().collect() };
                Err(combined(e, recovery))
            }
        }
    }

    fn resume_after_read_error(&mut self, backend: &mut impl Backend, error: AppError) -> AppError {
        // Recording already released the keys. A temporary pool/read failure must not leave
        // the application suspended indefinitely; use the last committed snapshot, without
        // writing it back to the database. Still report the original read error to the caller.
        let recovery = self.last_saved.clone().and_then(|saved| self.resume(backend, &saved).err());
        combined(error, recovery.map(|e| e.to_string()).into_iter().collect())
    }
}

static REGISTRATIONS: LazyLock<Mutex<Registrations>> = LazyLock::new(|| Mutex::new(Registrations::default()));
static CHANGING: AtomicBool = AtomicBool::new(false);
static SUSPENDED: AtomicBool = AtomicBool::new(false);
// Encode as id + 1 because shortcut id zero is valid.
static APPROVED: [AtomicU64; 3] = [const { AtomicU64::new(0) }; 3];

fn allowed(suspended: bool, approved: u64, id: u32) -> bool {
    !suspended && approved == u64::from(id) + 1
}

struct NativeBackend<'a> { app: &'a AppHandle, conn: Option<&'a Connection> }

impl Backend for NativeBackend<'_> {
    fn register(&mut self, binding: &Binding) -> AppResult<()> {
        let action = binding.action;
        self.app.global_shortcut().on_shortcut(binding.shortcut, move |app, key, event| {
            if event.state == ShortcutState::Pressed && allowed(SUSPENDED.load(Ordering::SeqCst), APPROVED[action.index()].load(Ordering::SeqCst), key.id()) {
                #[cfg(feature = "native-validation")]
                crate::validation::record("shortcut_pressed", serde_json::json!({"action":action}));
                action.run(app);
            }
        }).map_err(|e| AppError::Other(tf("err.shortcutTaken", &[("acc", &binding.accelerator), ("e", &e)])))
    }

    fn unregister(&mut self, binding: &Binding) -> AppResult<()> {
        self.app.global_shortcut().unregister(binding.shortcut).map_err(|e| AppError::Other(tf("err.shortcutRemove", &[("acc", &binding.accelerator), ("e", &e)])))
    }

    fn save(&mut self, action: Action, accelerator: &str) -> AppResult<()> {
        let conn = self.conn.ok_or_else(|| AppError::Other("Shortcut settings connection is unavailable.".into()))?;
        settings::set(conn, action.setting_key(), &accelerator)
    }

    fn gate(&mut self, state: &Registrations) {
        // Suspend first, then publish approvals; resume only after the whole snapshot is ready.
        if state.suspended { SUSPENDED.store(true, Ordering::SeqCst); }
        for action in Action::ALL {
            APPROVED[action.index()].store(state.approved[action.index()].map_or(0, |id| u64::from(id) + 1), Ordering::SeqCst);
        }
        SUSPENDED.store(state.suspended, Ordering::SeqCst);
    }

    fn display(&mut self, action: Action, accelerator: Option<&str>) {
        tray::set_accelerator(self.app, action, accelerator);
    }
}

fn read_saved(conn: &Connection) -> AppResult<[String; 3]> {
    let mut saved = [String::new(), String::new(), String::new()];
    for action in Action::ALL {
        saved[action.index()] = settings::get_or(conn, action.setting_key(), action.default_accelerator().to_string())?;
    }
    Ok(saved)
}

/// Serialize the complete operation on the UI thread. Wry executes this inline when already
/// on that thread (including setup/window-close), as the shortcut plugin itself requires.
/// Never hold REGISTRATIONS across an OS call or while waiting for the UI queue.
fn with_native<T: Send + 'static>(app: &AppHandle, recover_read_error: bool, operation: impl FnOnce(&mut Registrations, &mut NativeBackend<'_>, &[String; 3]) -> AppResult<T> + Send + 'static) -> AppResult<T> {
    let (tx, rx) = mpsc::sync_channel(1);
    let app_for_task = app.clone();
    app.run_on_main_thread(move || {
        let result = (|| {
            if CHANGING.swap(true, Ordering::SeqCst) { return Err(AppError::Other(t("err.shortcutBusy"))); }
            struct ChangeGuard;
            impl Drop for ChangeGuard { fn drop(&mut self) { CHANGING.store(false, Ordering::SeqCst); } }
            let _guard = ChangeGuard;
            // Obtain connection and all saved values before changing native registration.
            let app_state = app_for_task.state::<AppState>();
            let storage = (|| {
                let conn = app_state.pool.get()?;
                let saved = read_saved(&conn)?;
                Ok::<_, AppError>((conn, saved))
            })();
            let mut state = REGISTRATIONS.lock().unwrap_or_else(|e| e.into_inner()).clone();
            let result = match storage {
                Ok((conn, saved)) => {
                    let mut backend = NativeBackend { app: &app_for_task, conn: Some(&conn) };
                    operation(&mut state, &mut backend, &saved)
                }
                Err(error) if recover_read_error => {
                    let mut backend = NativeBackend { app: &app_for_task, conn: None };
                    Err(state.resume_after_read_error(&mut backend, error))
                }
                Err(error) => Err(error),
            };
            *REGISTRATIONS.lock().unwrap_or_else(|e| e.into_inner()) = state;
            result
        })();
        let _ = tx.send(result);
    })?;
    rx.recv().map_err(|e| AppError::Other(e.to_string()))?
}

/// Startup failures are nonfatal; only successfully restored bindings appear in the tray.
pub fn init(app: &AppHandle) {
    if let Err(e) = resume(app) { log::warn!("shortcut initialization: {e}"); }
}

pub fn suspend(app: &AppHandle) -> AppResult<()> {
    with_native(app, false, |state, backend, saved| state.suspend(backend, saved))
}

pub fn resume(app: &AppHandle) -> AppResult<()> {
    with_native(app, true, |state, backend, saved| state.resume(backend, saved))
}

pub fn reset(app: &AppHandle, action: Action) -> AppResult<String> {
    set(app, action, action.default_accelerator())
}

pub fn set(app: &AppHandle, action: Action, accelerator: &str) -> AppResult<String> {
    let accelerator = accelerator.to_string();
    with_native(app, false, move |state, backend, saved| state.set(backend, saved, action, &accelerator))
}

#[cfg(test)]
#[path = "shortcut_tests.rs"]
mod tests;
