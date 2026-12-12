//! Explicit, one-shot restoration interruption in an owned validation profile.
//! This module and both call sites are absent from ordinary product builds.
use std::fs::OpenOptions;
use std::io::Write;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::{AppHandle, Manager};

use crate::error::{AppError, AppResult};
use crate::paths::AppPaths;

const ARM_FILE: &str = ".restore-interruption-arm.json";
const RECEIPT_FILE: &str = "restore-interruption.json";
const RELEASE_FILE: &str = ".restore-interruption-release";
const EXIT_CODE: u32 = 137;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Stage { JournalWritten, DatabaseReplaced }

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Arm { stage: Stage, nonce: String }

fn checked_root(paths: &AppPaths) -> AppResult<PathBuf> {
    let root = super::ROOT.get().ok_or_else(|| AppError::Other("validation is not initialized".into()))?;
    if paths.root.canonicalize()? != root.join("appdata/PebbleNote").canonicalize()? {
        return Err(AppError::Other("restore fault is outside the isolated profile".into()));
    }
    Ok(root.clone())
}

fn write_new(file: PathBuf, value: &impl Serialize) -> AppResult<()> {
    let mut stream = OpenOptions::new().write(true).create_new(true).open(file)?;
    stream.write_all(&serde_json::to_vec(value)?)?;
    stream.sync_all()?;
    Ok(())
}

pub fn arm(app: &AppHandle, input: &str) -> AppResult<Value> {
    if input.len() > 256 { return Err(AppError::Other("invalid restore interruption request".into())); }
    let arm: Arm = serde_json::from_str(input)?;
    if arm.nonce.len() != 32 || !arm.nonce.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(AppError::Other("restore interruption requires a 32-digit hex nonce".into()));
    }
    let state = app.state::<crate::state::AppState>();
    let root = checked_root(&state.paths)?;
    if root.join(RECEIPT_FILE).exists() || root.join(RELEASE_FILE).exists() || state.paths.root.join("restore-pending.db").exists()
        || state.paths.root.join("restore-journal.json").exists() {
        return Err(AppError::Other("restore interruption requires a fresh profile with no pending restore".into()));
    }
    write_new(root.join(ARM_FILE), &arm)?;
    Ok(json!({"stage":arm.stage,"nonce":arm.nonce,"armed":true}))
}

/// Called only at real durable-journal / atomic-replacement boundaries. No files
/// or journals are fabricated by the runner. Removing the arm before termination
/// lets the next process execute the ordinary recovery path without faulting again.
pub fn at_stage(paths: &AppPaths, stage: Stage) -> AppResult<()> {
    // DB unit tests may use this feature without starting the validation app.
    // An interruption can only be armed after initialize() and live IPC identity.
    if super::ROOT.get().is_none() { return Ok(()); }
    let root = checked_root(paths)?;
    let arm_path = root.join(ARM_FILE);
    let bytes = match std::fs::read(&arm_path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    let arm: Arm = serde_json::from_slice(&bytes)?;
    if arm.stage != stage { return Ok(()); }
    if arm.nonce.len() != 32 || !arm.nonce.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(AppError::Other("invalid restore interruption nonce".into()));
    }
    write_new(root.join(RECEIPT_FILE), &json!({
        "schemaVersion":1,"stage":stage,"nonce":arm.nonce,"pid":std::process::id(),
        "profileRoot":root,"dataDir":paths.root,"exe":std::env::current_exe()?,
        "epochMs":crate::db::now_ms(),"terminationMethod":"TerminateProcess(current process)",
        "requestedExitCode":EXIT_CODE,
    }))?;
    std::fs::remove_file(&arm_path)?;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetCurrentProcess() -> isize;
        fn TerminateProcess(process: isize, exit_code: u32) -> i32;
    }
    // Let the external observer acquire a process handle before termination, so
    // it can verify the actual exit code without a PID reuse race. No restore
    // operation runs between this boundary and the controlled interruption.
    let release_path = root.join(RELEASE_FILE);
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
    loop {
        match std::fs::read_to_string(&release_path) {
            Ok(value) if value == arm.nonce => { std::fs::remove_file(&release_path)?; break; }
            Ok(_) => return Err(AppError::Other("invalid restore interruption release".into())),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        if std::time::Instant::now() >= deadline {
            return Err(AppError::Other("restore interruption observer did not acquire the process".into()));
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    // TerminateProcess on the current process bypasses Rust/DLL cleanup and uses
    // an explicit exit code rather than raising an abort exception.
    unsafe { TerminateProcess(GetCurrentProcess(), EXIT_CODE); }
    Err(AppError::Other(format!("validation termination returned unexpectedly: {}", std::io::Error::last_os_error())))
}
