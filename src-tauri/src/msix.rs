//! Package identity and runtime setup. No package registration or certificate changes.
use crate::error::{AppError, AppResult};

mod runtime_setup;

/// A zero-length probe returns INSUFFICIENT_BUFFER for a packaged process. Other
/// failures must not route a packaged process into the unpackaged registry path.
#[cfg(any(windows, test))]
fn package_probe_result(status: u32, required_length: u32) -> AppResult<bool> {
    match (status, required_length) {
        (15700, _) => Ok(false), // APPMODEL_ERROR_NO_PACKAGE
        (122, 2..) => Ok(true),  // ERROR_INSUFFICIENT_BUFFER, including terminating NUL
        _ => Err(AppError::Other(format!(
            "Cannot determine Windows package identity (status {status}, length {required_length})"
        ))),
    }
}

pub(crate) fn is_packaged() -> AppResult<bool> {
    #[cfg(windows)]
    {
        use windows::Win32::Storage::Packaging::Appx::GetCurrentPackageFullName;
        let mut length = 0;
        // The API explicitly permits a null buffer when probing for its length.
        let status = unsafe { GetCurrentPackageFullName(&mut length, None) };
        package_probe_result(status.0, length)
    }
    #[cfg(not(windows))]
    {
        Ok(false)
    }
}

/// The package family name (`Name_PublisherId`) of a packaged process, None otherwise.
pub(crate) fn package_family_name() -> Option<String> {
    #[cfg(windows)]
    {
        use windows::Win32::Storage::Packaging::Appx::GetCurrentPackageFamilyName;
        let mut length = 0u32;
        let status = unsafe { GetCurrentPackageFamilyName(&mut length, None) };
        if status.0 != 122 || length < 2 { return None; }
        let mut buffer = vec![0u16; length as usize];
        let status = unsafe { GetCurrentPackageFamilyName(&mut length, Some(windows::core::PWSTR(buffer.as_mut_ptr()))) };
        if status.0 != 0 { return None; }
        let end = buffer.iter().position(|c| *c == 0).unwrap_or(buffer.len());
        Some(String::from_utf16_lossy(&buffer[..end]))
    }
    #[cfg(not(windows))]
    {
        None
    }
}

#[cfg(any(windows, test))]
fn fixed_runtime_directory(executable: &std::path::Path) -> AppResult<Option<std::path::PathBuf>> {
    let directory = executable
        .parent()
        .ok_or_else(|| AppError::Other("Cannot locate the packaged application directory".into()))?
        .join("WebView2");
    if !directory.exists() { return Ok(None); }
    if !directory.join("msedgewebview2.exe").is_file() {
        return Err(AppError::Other(
            "The packaged WebView2 runtime is missing. Repair or reinstall PebbleNote from Microsoft Store.".into()
        ));
    }
    Ok(Some(directory))
}

/// Called before Tauri creates any WebView. Lightweight Store packages reuse
/// Evergreen, installing it with the bundled Microsoft bootstrapper when missing.
/// Explicit offline packages can still carry a fixed runtime. NSIS keeps its own
/// install-time bootstrapper handling.
pub(crate) fn prepare_runtime() -> AppResult<()> {
    #[cfg(windows)]
    if is_packaged()? {
        let executable = std::env::current_exe()?;
        let directory = fixed_runtime_directory(&executable)?;
        // SAFETY: Windows environment mutation is thread-safe, and this runs before
        // the application starts its workers. The package location is OS protected.
        unsafe {
            if let Some(directory) = directory {
                std::env::set_var("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER", directory);
                return Ok(());
            }
            std::env::remove_var("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER");
        }
        if !runtime_setup::prepare(&executable)? { std::process::exit(0); }
    }
    Ok(())
}

/// Runtime errors happen before a WebView exists. Show them through Win32 so a
/// release build without a console does not silently disappear on a broken install.
pub(crate) fn report_startup_error(error: &AppError) {
    #[cfg(windows)]
    {
        use windows::{
            Win32::UI::WindowsAndMessaging::{MB_ICONERROR, MB_OK, MessageBoxW},
            core::HSTRING,
        };
        let message = HSTRING::from(format!("PebbleNote could not start.\n\n{error}"));
        let title = HSTRING::from("PebbleNote");
        unsafe {
            let _ = MessageBoxW(None, &message, &title, MB_OK | MB_ICONERROR);
        }
    }
    #[cfg(not(windows))]
    eprintln!("PebbleNote could not start: {error}");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn package_detection_does_not_treat_api_failure_as_unpacked() {
        assert!(!package_probe_result(15700, 0).unwrap());
        assert!(package_probe_result(122, 64).unwrap());
        for (status, length) in [(5, 0), (0, 0), (122, 0), (122, 1)] {
            assert!(package_probe_result(status, length).is_err());
        }
    }

    #[test]
    fn fixed_runtime_is_optional_but_an_incomplete_offline_package_is_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let executable = dir.path().join("PebbleNote.exe");
        assert_eq!(fixed_runtime_directory(&executable).unwrap(), None);
        let runtime = dir.path().join("WebView2");
        std::fs::create_dir(&runtime).unwrap();
        // A directory with the executable's name cannot satisfy the runtime gate.
        std::fs::create_dir(runtime.join("msedgewebview2.exe")).unwrap();
        assert!(fixed_runtime_directory(&executable).is_err());
        std::fs::remove_dir(runtime.join("msedgewebview2.exe")).unwrap();
        std::fs::write(runtime.join("msedgewebview2.exe"), b"test runtime marker").unwrap();
        assert_eq!(fixed_runtime_directory(&executable).unwrap(), Some(runtime));
    }
}
