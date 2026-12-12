//! Startup failure reporting (PRD-0.2 A-01). Every setup step reports through one localized
//! native dialog, and panics are written to the log folder even before the log plugin runs.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use crate::error::AppError;
use crate::i18n::tf;

const PANIC_LOG: &str = "pebblenote-panic.log";
/// The panic log is truncated past this size so a crash loop cannot fill the disk.
const PANIC_LOG_MAX: u64 = 256 * 1024;

static LOG_DIR: OnceLock<PathBuf> = OnceLock::new();

/// Records panics with their thread and location. A panic on the main thread ends the app
/// (the event loop cannot unwind), so it also gets a dialog instead of a silent exit.
pub fn install_panic_hook(log_dir: &Path) {
    let _ = LOG_DIR.set(log_dir.to_path_buf());
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let thread = std::thread::current();
        let name = thread.name().unwrap_or("unnamed");
        let line = format!("unix_ms={} panic in thread '{name}': {info}", crate::db::now_ms());
        log::error!("{line}");
        append_panic_log(&line);
        if name == "main" {
            let logs = LOG_DIR.get().map(|p| p.display().to_string()).unwrap_or_default();
            show_error(&tf("startup.crash", &[("logs", &logs)]));
        }
        default(info);
    }));
}

fn append_panic_log(line: &str) {
    let Some(dir) = LOG_DIR.get() else { return };
    let path = dir.join(PANIC_LOG);
    let truncate = std::fs::metadata(&path).is_ok_and(|m| m.len() > PANIC_LOG_MAX);
    let file = std::fs::OpenOptions::new().create(true).write(true).append(!truncate).truncate(truncate).open(&path);
    if let Ok(mut file) = file {
        let _ = writeln!(file, "{line}");
    }
}

/// The user-facing explanation of a startup failure, in the current language.
pub fn message(error: &AppError, data_dir: &Path, log_dir: &Path) -> String {
    let data = data_dir.display().to_string();
    match error {
        AppError::NewerSchema { found, supported } => tf(
            "startup.newerSchema",
            &[("found", found), ("supported", supported), ("data", &data)],
        ),
        other => tf("startup.failed", &[("e", other), ("data", &data), ("logs", &log_dir.display())]),
    }
}

/// Logs and shows a startup failure. The caller exits afterwards.
pub fn report(error: &AppError, data_dir: &Path, log_dir: &Path) {
    log::error!("startup failed: {error}");
    show_error(&message(error, data_dir, log_dir));
}

pub fn show_error(text: &str) {
    message_box(text, true);
}

/// Startup continues after this; used when a problem was worked around (e.g. a skipped restore).
pub fn show_warning(text: &str) {
    // Automated validation runs have no one to dismiss a dialog.
    if cfg!(feature = "native-validation") || cfg!(test) {
        log::warn!("{text}");
        return;
    }
    message_box(text, false);
}

fn message_box(text: &str, error: bool) {
    #[cfg(windows)]
    {
        use windows::{
            Win32::UI::WindowsAndMessaging::{MB_ICONERROR, MB_ICONWARNING, MB_OK, MB_SETFOREGROUND, MessageBoxW},
            core::HSTRING,
        };
        let title = HSTRING::from(crate::i18n::t("app.name"));
        let icon = if error { MB_ICONERROR } else { MB_ICONWARNING };
        unsafe {
            let _ = MessageBoxW(None, &HSTRING::from(text), &title, MB_OK | icon | MB_SETFOREGROUND);
        }
    }
    #[cfg(not(windows))]
    eprintln!("{text}");
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::i18n::{self, Lang};

    #[test]
    fn newer_schema_gets_its_own_upgrade_message() {
        i18n::set(Lang::En);
        let text = message(&AppError::NewerSchema { found: 12, supported: 9 }, Path::new("D:/data"), Path::new("D:/data/logs"));
        assert!(text.contains("newer version") && text.contains("v12") && text.contains("v9"), "{text}");
        assert!(text.contains("D:/data"), "{text}");
        i18n::set(Lang::Ko);
        let text = message(&AppError::Other("disk full".into()), Path::new("D:/data"), Path::new("D:/data/logs"));
        assert!(text.contains("disk full") && text.contains("D:/data/logs") && text.contains("새 데이터베이스를 만들지"), "{text}");
    }
}
