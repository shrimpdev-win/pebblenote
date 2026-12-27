//! Failure injection covers the same registration/SQLite sequence as the native adapter.
//! These tests never register a real OS shortcut or access an application profile.
use super::*;

#[derive(Debug, PartialEq, Eq)]
enum Call {
    Register(u32),
    Unregister(u32),
    Save(Action),
}

struct Fake {
    conn: Connection,
    registered: BTreeMap<u32, Action>,
    fail_register: BTreeMap<u32, usize>,
    fail_unregister: BTreeMap<u32, usize>,
    calls: Vec<Call>,
    approved: [Option<u32>; 3],
    suspended: bool,
    displayed: [Option<String>; 3],
}

fn id(accelerator: &str) -> u32 { parse(accelerator).unwrap().id() }

fn fail_once(failures: &mut BTreeMap<u32, usize>, id: u32) -> bool {
    match failures.get_mut(&id) {
        Some(count) if *count > 0 => { *count -= 1; true }
        _ => false,
    }
}

impl Backend for Fake {
    fn register(&mut self, binding: &Binding) -> AppResult<()> {
        let id = binding.shortcut.id();
        self.calls.push(Call::Register(id));
        if fail_once(&mut self.fail_register, id) {
            return Err(AppError::Other(format!("register failed {id}")));
        }
        if self.registered.contains_key(&id) {
            return Err(AppError::Other(format!("already registered {id}")));
        }
        self.registered.insert(id, binding.action);
        Ok(())
    }

    fn unregister(&mut self, binding: &Binding) -> AppResult<()> {
        let id = binding.shortcut.id();
        self.calls.push(Call::Unregister(id));
        if fail_once(&mut self.fail_unregister, id) {
            return Err(AppError::Other(format!("unregister failed {id}")));
        }
        assert_eq!(self.registered.remove(&id), Some(binding.action));
        Ok(())
    }

    fn save(&mut self, action: Action, accelerator: &str) -> AppResult<()> {
        self.calls.push(Call::Save(action));
        settings::set(&self.conn, action.setting_key(), &accelerator)
    }

    fn gate(&mut self, state: &Registrations) {
        self.approved = state.approved;
        self.suspended = state.suspended;
    }

    fn display(&mut self, action: Action, accelerator: Option<&str>) {
        self.displayed[action.index()] = accelerator.map(str::to_string);
    }
}

impl Fake {
    fn new(mut conn: Connection) -> Self {
        crate::db::migrations::run(&mut conn).unwrap();
        for action in Action::ALL {
            settings::set(&conn, action.setting_key(), &action.default_accelerator()).unwrap();
        }
        Self {
            conn, registered: BTreeMap::new(), fail_register: BTreeMap::new(),
            fail_unregister: BTreeMap::new(), calls: Vec::new(), approved: [None; 3],
            suspended: false, displayed: [None, None, None],
        }
    }

    fn deny_save(&self) {
        self.conn.execute_batch("CREATE TRIGGER deny_shortcut_update BEFORE UPDATE ON settings
            WHEN NEW.key = 'shortcut.flyout'
            BEGIN SELECT RAISE(ABORT, 'shortcut save denied'); END;").unwrap();
    }

    fn allow_save(&self) {
        self.conn.execute_batch("DROP TRIGGER deny_shortcut_update;").unwrap();
    }

    fn permits(&self, action: Action, id: u32) -> bool {
        allowed(self.suspended, self.approved[action.index()].map_or(0, |id| u64::from(id) + 1), id)
    }

    fn assert_consistent(&self) {
        let saved = read_saved(&self.conn).unwrap();
        assert!(!self.suspended);
        let expected_registered = saved.iter().filter(|acc| !acc.trim().is_empty()).count();
        assert_eq!(self.registered.len(), expected_registered);
        for action in Action::ALL {
            let acc = &saved[action.index()];
            if acc.trim().is_empty() {
                assert_eq!(self.approved[action.index()], None);
                assert_eq!(self.displayed[action.index()], None);
                assert!(!self.registered.values().any(|a| *a == action));
            } else {
                let key = id(acc);
                assert_eq!(self.registered.get(&key), Some(&action));
                assert!(self.permits(action, key));
                assert_eq!(self.displayed[action.index()].as_ref(), Some(acc));
            }
        }
    }
}

fn fixture_with(conn: Connection) -> (Registrations, Fake) {
    let mut backend = Fake::new(conn);
    let mut state = Registrations::default();
    let saved = read_saved(&backend.conn).unwrap();
    state.resume(&mut backend, &saved).unwrap();
    backend.assert_consistent();
    backend.calls.clear();
    (state, backend)
}

fn fixture() -> (Registrations, Fake) {
    fixture_with(Connection::open_in_memory().unwrap())
}

fn change_action(state: &mut Registrations, backend: &mut Fake, action: Action, accelerator: &str) -> AppResult<String> {
    let saved = read_saved(&backend.conn)?;
    state.set(backend, &saved, action, accelerator)
}

fn change(state: &mut Registrations, backend: &mut Fake, accelerator: &str) -> AppResult<String> {
    change_action(state, backend, Action::Flyout, accelerator)
}

const NEW: &str = "Ctrl+Alt+V";
const OLD: &str = "Ctrl+Shift+V";

#[test]
fn validation_happens_before_any_native_or_database_change() {
    let (mut state, mut backend) = fixture();
    for invalid in ["Ctrl+invalid-key", "Ctrl+Shift+N"] {
        assert!(change(&mut state, &mut backend, invalid).is_err());
        assert!(backend.calls.is_empty());
        backend.assert_consistent();
    }
    // The production entry point reads every setting before passing control to the engine.
    backend.conn.execute("UPDATE settings SET value = 'not-json' WHERE key = 'shortcut.newNote'", []).unwrap();
    assert!(change(&mut state, &mut backend, NEW).is_err());
    assert!(backend.calls.is_empty());
}

#[test]
fn failed_reservation_keeps_old_key_and_retry_commits_in_order() {
    let (mut state, mut backend) = fixture();
    backend.fail_register.insert(id(NEW), 1);
    assert!(change(&mut state, &mut backend, NEW).is_err());
    assert_eq!(backend.calls, [Call::Register(id(NEW))]);
    backend.assert_consistent();
    backend.calls.clear();
    assert_eq!(change(&mut state, &mut backend, NEW).unwrap(), NEW);
    assert_eq!(backend.calls, [Call::Register(id(NEW)), Call::Unregister(id(OLD)), Call::Save(Action::Flyout)]);
    backend.assert_consistent();
}

#[test]
fn old_key_removal_failure_discards_reservation_without_saving() {
    let (mut state, mut backend) = fixture();
    backend.fail_unregister.insert(id(OLD), 1);
    assert!(change(&mut state, &mut backend, NEW).is_err());
    assert_eq!(backend.calls, [Call::Register(id(NEW)), Call::Unregister(id(OLD)), Call::Unregister(id(NEW))]);
    backend.assert_consistent();
}

#[test]
fn sqlite_failure_restores_native_key_and_persisted_value_after_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("shortcuts.db");
    let (mut state, mut backend) = fixture_with(Connection::open(&path).unwrap());
    backend.deny_save();
    assert!(change(&mut state, &mut backend, NEW).unwrap_err().to_string().contains("shortcut save denied"));
    assert_eq!(backend.calls, [Call::Register(id(NEW)), Call::Unregister(id(OLD)), Call::Save(Action::Flyout), Call::Unregister(id(NEW)), Call::Register(id(OLD))]);
    backend.assert_consistent();
    let reopened = Connection::open(&path).unwrap();
    assert_eq!(read_saved(&reopened).unwrap()[0], OLD);
    backend.allow_save();
    change(&mut state, &mut backend, NEW).unwrap();
    backend.assert_consistent();
    assert_eq!(read_saved(&reopened).unwrap()[0], NEW);
}

#[test]
fn failed_new_key_cleanup_stays_tracked_but_cannot_dispatch() {
    let (mut state, mut backend) = fixture();
    backend.deny_save();
    backend.fail_unregister.insert(id(NEW), 1);
    let error = change(&mut state, &mut backend, NEW).unwrap_err().to_string();
    assert!(error.contains("shortcut save denied") && error.contains("unregister failed"));
    assert_eq!(backend.registered.len(), 4);
    assert!(state.known.contains_key(&id(NEW)));
    assert!(!backend.permits(Action::Flyout, id(NEW)));
    assert!(backend.permits(Action::Flyout, id(OLD)));
    // Same saved key is not an early-return: it retries cleanup, without writing the DB.
    backend.calls.clear();
    assert_eq!(change(&mut state, &mut backend, OLD).unwrap(), OLD);
    assert_eq!(backend.calls, [Call::Unregister(id(NEW))]);
    backend.assert_consistent();
}

#[test]
fn failed_old_key_restore_clears_display_and_same_value_retry_repairs_it() {
    let (mut state, mut backend) = fixture();
    backend.deny_save();
    backend.fail_register.insert(id(OLD), 1);
    let error = change(&mut state, &mut backend, NEW).unwrap_err().to_string();
    assert!(error.contains("shortcut save denied") && error.contains("register failed"));
    assert_eq!(read_saved(&backend.conn).unwrap()[0], OLD);
    assert_eq!(backend.displayed[0], None);
    assert!(!backend.permits(Action::Flyout, id(OLD)));
    assert!(!backend.permits(Action::Flyout, id(NEW)));
    backend.calls.clear();
    assert_eq!(change(&mut state, &mut backend, "Control+Shift+V").unwrap(), OLD);
    assert_eq!(backend.calls, [Call::Register(id(OLD))]);
    backend.assert_consistent();
    backend.calls.clear();
    change(&mut state, &mut backend, OLD).unwrap();
    assert!(backend.calls.is_empty());
}

#[test]
fn recording_keeps_callbacks_disabled_until_resume_and_resume_is_idempotent() {
    let (mut state, mut backend) = fixture();
    let saved = read_saved(&backend.conn).unwrap();
    state.suspend(&mut backend, &saved).unwrap();
    assert!(backend.registered.is_empty());
    assert!(backend.suspended);
    change(&mut state, &mut backend, NEW).unwrap();
    assert_eq!(backend.registered.len(), 1); // reservation, not yet dispatchable
    assert!(!backend.permits(Action::Flyout, id(NEW)));
    assert!(backend.displayed.iter().all(Option::is_none));
    let saved = read_saved(&backend.conn).unwrap();
    state.resume(&mut backend, &saved).unwrap();
    backend.assert_consistent();
    backend.calls.clear();
    state.resume(&mut backend, &saved).unwrap();
    assert!(backend.calls.is_empty());
    backend.assert_consistent();
}

#[test]
fn suspend_failure_restores_other_keys_and_resume_failure_can_be_retried() {
    let (mut state, mut backend) = fixture();
    let saved = read_saved(&backend.conn).unwrap();
    backend.fail_unregister.insert(id(OLD), 1);
    assert!(state.suspend(&mut backend, &saved).is_err());
    backend.assert_consistent();
    state.suspend(&mut backend, &saved).unwrap();
    backend.fail_register.insert(id(OLD), 1);
    assert!(state.resume(&mut backend, &saved).is_err());
    assert_eq!(backend.displayed[0], None);
    assert!(!backend.permits(Action::Flyout, id(OLD)));
    assert_eq!(backend.registered.len(), 2);
    backend.calls.clear();
    state.resume(&mut backend, &saved).unwrap();
    assert_eq!(backend.calls, [Call::Register(id(OLD))]);
    backend.assert_consistent();
}

#[test]
fn save_failure_while_recording_remains_suspended_and_resume_restores_all() {
    let (mut state, mut backend) = fixture();
    let saved = read_saved(&backend.conn).unwrap();
    state.suspend(&mut backend, &saved).unwrap();
    backend.deny_save();
    assert!(change(&mut state, &mut backend, NEW).is_err());
    assert_eq!(read_saved(&backend.conn).unwrap(), saved);
    assert!(backend.suspended);
    assert!(!backend.permits(Action::Flyout, id(OLD)));
    state.resume(&mut backend, &saved).unwrap();
    backend.assert_consistent();
}

#[test]
fn resume_read_failure_restores_latest_committed_snapshot_without_writing_it_back() {
    let (mut state, mut backend) = fixture();
    let saved = read_saved(&backend.conn).unwrap();
    state.suspend(&mut backend, &saved).unwrap();
    change(&mut state, &mut backend, NEW).unwrap();
    // The setting was saved during recording, but the subsequent resume cannot read settings.
    backend.conn.execute("UPDATE settings SET value = 'not-json' WHERE key = 'shortcut.toggleNotes'", []).unwrap();
    let read_error = read_saved(&backend.conn).unwrap_err();
    let expected_error = read_error.to_string();
    backend.calls.clear();
    let error = state.resume_after_read_error(&mut backend, read_error).to_string();
    assert_eq!(error, expected_error); // restoration does not hide the original storage error
    assert!(!backend.suspended);
    assert!(backend.permits(Action::Flyout, id(NEW)));
    assert!(!backend.permits(Action::Flyout, id(OLD)));
    assert_eq!(backend.registered.len(), 3);
    assert_eq!(backend.displayed[0].as_deref(), Some(NEW));
    assert!(!backend.calls.iter().any(|c| matches!(c, Call::Save(_))));
    assert!(read_saved(&backend.conn).is_err()); // cached data was not written over the DB
    assert_eq!(settings::get::<String>(&backend.conn, Action::Flyout.setting_key()).unwrap().as_deref(), Some(NEW));
    settings::set(&backend.conn, Action::ToggleNotes.setting_key(), &Action::ToggleNotes.default_accelerator()).unwrap();
    // The ordinary reset path now remains usable instead of inheriting suspended=true.
    change(&mut state, &mut backend, OLD).unwrap();
    backend.assert_consistent();
}

#[test]
fn read_failure_fallback_never_uses_failed_draft_and_reports_native_recovery_failure() {
    let (mut state, mut backend) = fixture();
    let saved = read_saved(&backend.conn).unwrap();
    state.suspend(&mut backend, &saved).unwrap();
    backend.deny_save();
    assert!(change(&mut state, &mut backend, NEW).is_err());
    state.suspend(&mut backend, &saved).unwrap();
    backend.conn.execute("UPDATE settings SET value = 'not-json' WHERE key = 'shortcut.toggleNotes'", []).unwrap();
    backend.fail_register.insert(id(OLD), 1);
    let read_error = read_saved(&backend.conn).unwrap_err();
    let expected_error = read_error.to_string();
    let error = state.resume_after_read_error(&mut backend, read_error).to_string();
    assert!(error.contains(&expected_error) && error.contains("register failed"));
    assert!(!backend.suspended);
    assert_eq!(backend.displayed[0], None);
    assert!(!backend.permits(Action::Flyout, id(NEW)));
    assert!(!state.known.contains_key(&id(NEW)));
    backend.calls.clear();
    let read_error = read_saved(&backend.conn).unwrap_err();
    state.resume_after_read_error(&mut backend, read_error);
    assert_eq!(backend.calls, [Call::Register(id(OLD))]);
    assert!(backend.permits(Action::Flyout, id(OLD)));
    assert_eq!(backend.displayed[0].as_deref(), Some(OLD));
    assert_eq!(settings::get::<String>(&backend.conn, Action::Flyout.setting_key()).unwrap().as_deref(), Some(OLD));
}

#[test]
fn unbinding_clears_registration_display_and_persists_across_resume() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("unbind.db");
    let (mut state, mut backend) = fixture_with(Connection::open(&path).unwrap());

    assert_eq!(change(&mut state, &mut backend, "").unwrap(), "");
    assert_eq!(backend.calls, [Call::Unregister(id(OLD)), Call::Save(Action::Flyout)]);
    assert!(!backend.permits(Action::Flyout, id(OLD)));
    assert_eq!(backend.displayed[0], None);
    backend.assert_consistent();

    // Persisted empty string survives reopen and does not revert to the default accelerator.
    let reopened = Connection::open(&path).unwrap();
    assert_eq!(read_saved(&reopened).unwrap()[0], "");

    // Re-unbinding an already empty shortcut is a no-op with zero backend/DB calls.
    backend.calls.clear();
    assert_eq!(change(&mut state, &mut backend, "   ").unwrap(), "");
    assert!(backend.calls.is_empty());
    backend.assert_consistent();

    // Suspend/resume keeps the unbound action unregistered and leaves the other actions active.
    let saved = read_saved(&backend.conn).unwrap();
    state.suspend(&mut backend, &saved).unwrap();
    assert!(backend.registered.is_empty());
    backend.calls.clear();
    state.resume(&mut backend, &saved).unwrap();
    assert_eq!(backend.registered.len(), 2);
    assert!(!backend.calls.contains(&Call::Register(id(OLD))));
    backend.assert_consistent();

    // Fresh process startup (`Registrations::default()`) with persisted empty value stays unbound.
    let mut restarted = Registrations::default();
    let mut fresh_backend = Fake {
        conn: Connection::open(&path).unwrap(),
        registered: BTreeMap::new(),
        fail_register: BTreeMap::new(),
        fail_unregister: BTreeMap::new(),
        calls: Vec::new(),
        approved: [None; 3],
        suspended: false,
        displayed: [None, None, None],
    };
    let fresh_saved = read_saved(&fresh_backend.conn).unwrap();
    restarted.resume(&mut fresh_backend, &fresh_saved).unwrap();
    fresh_backend.assert_consistent();
    assert_eq!(fresh_backend.registered.len(), 2);
    assert_eq!(fresh_backend.displayed[0], None);

    // Unbinding all three actions leaves zero registered shortcuts across resume.
    change_action(&mut state, &mut backend, Action::NewNote, "").unwrap();
    change_action(&mut state, &mut backend, Action::ToggleNotes, "").unwrap();
    let all_empty = read_saved(&backend.conn).unwrap();
    assert_eq!(all_empty, ["", "", ""]);
    state.resume(&mut backend, &all_empty).unwrap();
    assert!(backend.registered.is_empty());
    assert!(backend.displayed.iter().all(Option::is_none));
    backend.assert_consistent();
}

#[test]
fn rollback_on_save_failure_when_unbinding_and_rebinding_from_unbound() {
    let (mut state, mut backend) = fixture();

    // 1) Save failure while unbinding restores the previous native binding and tray display.
    backend.deny_save();
    let err = change(&mut state, &mut backend, "").unwrap_err().to_string();
    assert!(err.contains("shortcut save denied"));
    assert_eq!(
        backend.calls,
        [Call::Unregister(id(OLD)), Call::Save(Action::Flyout), Call::Register(id(OLD))]
    );
    backend.assert_consistent();

    // 2) Unregister failure while unbinding leaves DB untouched and re-approves existing key.
    backend.allow_save();
    backend.calls.clear();
    backend.fail_unregister.insert(id(OLD), 1);
    assert!(change(&mut state, &mut backend, "").is_err());
    assert_eq!(backend.calls, [Call::Unregister(id(OLD))]);
    backend.assert_consistent();

    // 3) Unbind cleanly, then fail save while re-binding from unbound: must roll back to unbound.
    backend.calls.clear();
    assert_eq!(change(&mut state, &mut backend, "").unwrap(), "");
    backend.assert_consistent();

    backend.deny_save();
    backend.calls.clear();
    let err = change(&mut state, &mut backend, NEW).unwrap_err().to_string();
    assert!(err.contains("shortcut save denied"));
    assert_eq!(
        backend.calls,
        [Call::Register(id(NEW)), Call::Save(Action::Flyout), Call::Unregister(id(NEW))]
    );
    assert!(!state.known.contains_key(&id(NEW)));
    backend.assert_consistent();

    // 4) If rollback unregister ALSO fails when re-binding from unbound, leftover stays unapproved
    //    and a subsequent unbind retry cleans it up without rewriting DB.
    backend.fail_unregister.insert(id(NEW), 1);
    let err = change(&mut state, &mut backend, NEW).unwrap_err().to_string();
    assert!(err.contains("shortcut save denied") && err.contains("unregister failed"));
    assert!(state.known.contains_key(&id(NEW)));
    assert!(!backend.permits(Action::Flyout, id(NEW)));
    assert_eq!(backend.displayed[0], None);
    backend.calls.clear();
    assert_eq!(change(&mut state, &mut backend, "").unwrap(), "");
    assert_eq!(backend.calls, [Call::Unregister(id(NEW))]);
    backend.assert_consistent();

    // 5) Allowing save lets re-binding from unbound succeed cleanly.
    backend.allow_save();
    backend.calls.clear();
    assert_eq!(change(&mut state, &mut backend, NEW).unwrap(), NEW);
    assert_eq!(backend.calls, [Call::Register(id(NEW)), Call::Save(Action::Flyout)]);
    backend.assert_consistent();
}

#[test]
fn unbinding_frees_key_for_reassignment_to_another_action() {
    let (mut state, mut backend) = fixture();
    let new_note_default = Action::NewNote.default_accelerator();

    // Cannot assign Flyout's current key to NewNote while Flyout still holds it.
    assert!(change_action(&mut state, &mut backend, Action::NewNote, OLD).is_err());
    assert!(backend.calls.is_empty());
    backend.assert_consistent();

    // Unbind Flyout -> its former key becomes available to NewNote.
    assert_eq!(change(&mut state, &mut backend, "").unwrap(), "");
    backend.calls.clear();
    assert_eq!(change_action(&mut state, &mut backend, Action::NewNote, OLD).unwrap(), OLD);
    assert_eq!(
        backend.calls,
        [Call::Register(id(OLD)), Call::Unregister(id(new_note_default)), Call::Save(Action::NewNote)]
    );
    backend.assert_consistent();
    assert_eq!(backend.registered.get(&id(OLD)), Some(&Action::NewNote));
    assert!(backend.permits(Action::NewNote, id(OLD)));
    assert!(!backend.permits(Action::Flyout, id(OLD)));

    // Flyout now cannot reclaim OLD (duplicate with NewNote), but can bind to NewNote's freed default.
    backend.calls.clear();
    assert!(change(&mut state, &mut backend, OLD).is_err());
    assert!(backend.calls.is_empty());
    assert_eq!(change(&mut state, &mut backend, new_note_default).unwrap(), new_note_default);
    backend.assert_consistent();

    // Resume after suspend keeps the swapped layout intact.
    let saved = read_saved(&backend.conn).unwrap();
    state.suspend(&mut backend, &saved).unwrap();
    state.resume(&mut backend, &saved).unwrap();
    backend.assert_consistent();
}

#[test]
fn resume_after_read_error_preserves_unbound_shortcut_from_last_saved() {
    let (mut state, mut backend) = fixture();
    let saved = read_saved(&backend.conn).unwrap();
    state.suspend(&mut backend, &saved).unwrap();
    assert_eq!(change(&mut state, &mut backend, "").unwrap(), "");

    // Corrupt another shortcut row so resume cannot read DB and must fall back to last_saved.
    backend
        .conn
        .execute("UPDATE settings SET value = 'not-json' WHERE key = 'shortcut.toggleNotes'", [])
        .unwrap();
    let read_error = read_saved(&backend.conn).unwrap_err();
    backend.calls.clear();
    let _ = state.resume_after_read_error(&mut backend, read_error);
    assert!(!backend.suspended);
    assert_eq!(backend.registered.len(), 2);
    assert!(!backend.registered.contains_key(&id(OLD)));
    assert_eq!(backend.displayed[0], None);
    assert!(!backend.permits(Action::Flyout, id(OLD)));
    assert!(!backend.calls.iter().any(|c| matches!(c, Call::Save(_))));
}
