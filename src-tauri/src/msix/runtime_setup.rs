//! First-run Evergreen setup runs before there is a WebView or an application DB.
//! The small bootstrapper is authenticated while packaging and covered by MSIX signing.
use crate::error::{AppError, AppResult};

const BOOTSTRAPPER: &str = "WebView2Setup/MicrosoftEdgeWebview2Setup.exe";
const MIN_VERSION: [u32; 4] = [110, 0, 1531, 0];

fn supported_version(version: &str) -> bool {
    let parts: Vec<u32> = version.split('.').filter_map(|part| part.parse().ok()).collect();
    parts.len() == 4 && version.split('.').count() == 4 && parts.as_slice() >= MIN_VERSION.as_slice()
}

#[derive(Debug, PartialEq)]
enum Installed { Finished, Cancelled }

trait Setup {
    fn available(&mut self) -> AppResult<bool>;
    fn confirm(&mut self) -> bool;
    fn install(&mut self) -> AppResult<Installed>;
    fn retry(&mut self, error: &str) -> bool;
}

fn ensure_runtime(setup: &mut impl Setup) -> AppResult<bool> {
    if setup.available()? { return Ok(true); }
    if !setup.confirm() { return Ok(false); }
    loop {
        // A different app/launch may have installed the shared runtime while the
        // confirmation was visible. Never run another installer unnecessarily.
        if setup.available()? { return Ok(true); }
        let result = setup.install();
        if result.as_ref().is_ok_and(|value| *value == Installed::Cancelled) { return Ok(false); }
        // Exit 0 alone is insufficient; a child installer can finish later or fail.
        if setup.available()? { return Ok(true); }
        let detail = result.err().map(|error| error.to_string()).unwrap_or_default();
        if !setup.retry(&detail) { return Ok(false); }
    }
}

struct Messages {
    confirm: &'static str,
    failed: &'static str,
    missing: &'static str,
}

fn messages() -> Messages {
    use crate::i18n::Lang;
    match Lang::resolve("system") {
        Lang::Ko => Messages {
            confirm: "PebbleNote 실행에 Microsoft Edge WebView2가 필요합니다.\n\n확인을 누르면 Microsoft 설치 프로그램이 열리고 필요한 구성 요소를 다운로드합니다. 인터넷 연결이 필요합니다. 설치가 끝나면 PebbleNote가 자동으로 실행됩니다.",
            failed: "WebView2 설치를 완료하지 못했습니다. 인터넷 연결과 설치 권한을 확인한 뒤 다시 시도해 주세요. 취소하면 앱을 종료하며 다음 실행에서 다시 설치할 수 있습니다.",
            missing: "WebView2 설치 파일이 없습니다. PebbleNote를 다시 설치해 주세요.",
        },
        Lang::Ja => Messages {
            confirm: "PebbleNote の実行には Microsoft Edge WebView2 が必要です。\n\nOK を押すと Microsoft のインストーラーが開き、必要なコンポーネントをダウンロードします。インターネット接続が必要です。完了後、PebbleNote が自動的に起動します。",
            failed: "WebView2 をインストールできませんでした。接続とインストール権限を確認して再試行してください。キャンセルするとアプリを終了し、次の起動時に再試行できます。",
            missing: "WebView2 のインストーラーがありません。PebbleNote を再インストールしてください。",
        },
        Lang::ZhCn => Messages {
            confirm: "PebbleNote 需要 Microsoft Edge WebView2。\n\n点击确定将打开 Microsoft 安装程序并下载所需组件。需要连接互联网。安装完成后 PebbleNote 将自动启动。",
            failed: "未能完成 WebView2 安装。请检查网络连接和安装权限，然后重试。取消将退出应用，下次启动时可重新安装。",
            missing: "缺少 WebView2 安装程序。请重新安装 PebbleNote。",
        },
        Lang::ZhTw => Messages {
            confirm: "PebbleNote 需要 Microsoft Edge WebView2。\n\n按下確定將開啟 Microsoft 安裝程式並下載必要元件。需要網際網路連線。安裝完成後 PebbleNote 將自動啟動。",
            failed: "無法完成 WebView2 安裝。請檢查網路連線與安裝權限後重試。取消將結束應用程式，下次啟動時可重新安裝。",
            missing: "找不到 WebView2 安裝程式。請重新安裝 PebbleNote。",
        },
        Lang::En => Messages {
            confirm: "PebbleNote needs Microsoft Edge WebView2.\n\nSelect OK to open Microsoft's installer and download the required components. An internet connection is required. PebbleNote will open automatically after installation.",
            failed: "WebView2 installation did not complete. Check your internet connection and installation permissions, then retry. Cancel closes the app; you can try again on the next launch.",
            missing: "The WebView2 installer is missing. Please reinstall PebbleNote.",
        },
    }
}

#[cfg(windows)]
fn available() -> AppResult<bool> {
    use webview2_com::{CoTaskMemPWSTR, Microsoft::Web::WebView2::Win32::GetAvailableCoreWebView2BrowserVersionString};
    use windows::core::{PCWSTR, PWSTR};
    let mut pointer = PWSTR::null();
    let result = unsafe { GetAvailableCoreWebView2BrowserVersionString(PCWSTR::null(), &mut pointer) };
    let version = CoTaskMemPWSTR::from(pointer);
    match result {
        Ok(()) => Ok(supported_version(&version.to_string())),
        Err(error) if error.code().0 as u32 == 0x80070002 => Ok(false),
        Err(error) => Err(AppError::Other(format!("Cannot check Microsoft Edge WebView2: {error}"))),
    }
}

#[cfg(windows)]
pub(super) fn prepare(executable: &std::path::Path) -> AppResult<bool> {
    use windows::{core::HSTRING, Win32::UI::WindowsAndMessaging::{
        MessageBoxW, IDOK, IDRETRY, MB_ICONINFORMATION, MB_ICONWARNING, MB_OKCANCEL, MB_RETRYCANCEL,
    }};

    struct NativeSetup { bootstrapper: std::path::PathBuf, text: Messages }
    impl Setup for NativeSetup {
        fn available(&mut self) -> AppResult<bool> { available() }
        fn confirm(&mut self) -> bool {
            unsafe { MessageBoxW(None, &HSTRING::from(self.text.confirm), &HSTRING::from("PebbleNote"), MB_OKCANCEL | MB_ICONINFORMATION) == IDOK }
        }
        fn install(&mut self) -> AppResult<Installed> {
            if !self.bootstrapper.is_file() { return Err(AppError::Other(self.text.missing.into())); }
            // An EXE inside WindowsApps inherits the package context. Run a copy
            // outside the package with desktop breakaway enabled so Microsoft's
            // updater installs the shared runtime, not package-private state.
            let temporary = tempfile::Builder::new().prefix("pebblenote-webview2-").tempdir()?;
            let installer = temporary.path().join("MicrosoftEdgeWebview2Setup.exe");
            std::fs::copy(&self.bootstrapper, &installer)?;
            // Microsoft's own progress/cancel UI stays visible. No elevation or shell.
            let status = run_installer_process(&installer, "/install")
                .map_err(|error| AppError::Other(format!("Cannot start Microsoft WebView2 setup: {error}")))?;
            if matches!(status, 1223 | 1602 | 0x800704c7) {
                return Ok(Installed::Cancelled);
            }
            if status != 0 {
                return Err(AppError::Other(format!("Microsoft WebView2 setup: 0x{status:08X}")));
            }
            // Some bootstrapper versions return before their child installer.
            for _ in 0..60 {
                if available()? { return Ok(Installed::Finished); }
                std::thread::sleep(std::time::Duration::from_millis(500));
            }
            Ok(Installed::Finished)
        }
        fn retry(&mut self, error: &str) -> bool {
            let message = if error.is_empty() { self.text.failed.to_string() } else { format!("{}\n\n{error}", self.text.failed) };
            unsafe { MessageBoxW(None, &HSTRING::from(message), &HSTRING::from("PebbleNote"), MB_RETRYCANCEL | MB_ICONWARNING) == IDRETRY }
        }
    }
    let directory = executable.parent().ok_or_else(|| AppError::Other("Cannot locate PebbleNote".into()))?;
    ensure_runtime(&mut NativeSetup { bootstrapper: directory.join(BOOTSTRAPPER), text: messages() })
}

#[cfg(windows)]
fn run_installer_process(executable: &std::path::Path, arguments: &str) -> windows::core::Result<u32> {
    use std::{mem::size_of, os::windows::{ffi::OsStrExt, io::{AsRawHandle, FromRawHandle, OwnedHandle}}};
    use windows::{core::{HSTRING, PCWSTR, PWSTR}, Win32::{Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0}, System::Threading::*}};

    let mut bytes = 0;
    // The first call returns the required allocation size through `bytes`.
    let _ = unsafe { InitializeProcThreadAttributeList(None, 1, None, &mut bytes) };
    if bytes == 0 { return Err(windows::core::Error::from_thread()); }
    let mut allocation = vec![0usize; bytes.div_ceil(size_of::<usize>())];
    let list = LPPROC_THREAD_ATTRIBUTE_LIST(allocation.as_mut_ptr().cast());
    unsafe { InitializeProcThreadAttributeList(Some(list), 1, None, &mut bytes)?; }
    struct Attributes(LPPROC_THREAD_ATTRIBUTE_LIST);
    impl Drop for Attributes { fn drop(&mut self) { unsafe { DeleteProcThreadAttributeList(self.0); } } }
    let attributes = Attributes(list);
    // PROCESS_CREATION_DESKTOP_APP_BREAKAWAY_ENABLE_PROCESS_TREE, from winbase.h.
    let policy = 1u32;
    unsafe { UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_DESKTOP_APP_POLICY as usize,
        Some((&policy as *const u32).cast()), size_of::<u32>(), None, None)?; }
    let mut startup = STARTUPINFOEXW::default();
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    startup.lpAttributeList = list;
    let mut process = PROCESS_INFORMATION::default();
    let mut command: Vec<u16> = std::iter::once(b'"' as u16)
        .chain(executable.as_os_str().encode_wide())
        .chain("\" ".encode_utf16()).chain(arguments.encode_utf16()).chain(std::iter::once(0)).collect();
    // The executable is an explicit absolute path; arguments are fixed literals
    // owned by this module. No handle inheritance, shell, or elevation request.
    unsafe { CreateProcessW(&HSTRING::from(executable.as_os_str()), Some(PWSTR(command.as_mut_ptr())),
        None, None, false, EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW, None, PCWSTR::null(),
        &startup.StartupInfo, &mut process)?; }
    let owned_process = unsafe { OwnedHandle::from_raw_handle(process.hProcess.0) };
    unsafe { CloseHandle(process.hThread)?; }
    drop(attributes);
    let handle = HANDLE(owned_process.as_raw_handle());
    if unsafe { WaitForSingleObject(handle, INFINITE) } != WAIT_OBJECT_0 {
        return Err(windows::core::Error::from_thread());
    }
    let mut exit = 0;
    unsafe { GetExitCodeProcess(handle, &mut exit)?; }
    Ok(exit)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;

    struct Fake {
        available: VecDeque<bool>, confirm: bool, retry: bool,
        outcome: Installed, installs: usize, prompts: usize, retries: usize,
    }
    impl Setup for Fake {
        fn available(&mut self) -> AppResult<bool> { Ok(self.available.pop_front().unwrap_or(false)) }
        fn confirm(&mut self) -> bool { self.prompts += 1; self.confirm }
        fn install(&mut self) -> AppResult<Installed> {
            self.installs += 1;
            Ok(if self.outcome == Installed::Cancelled { Installed::Cancelled } else { Installed::Finished })
        }
        fn retry(&mut self, _: &str) -> bool { self.retries += 1; self.retry }
    }
    fn fake(availability: &[bool]) -> Fake {
        Fake { available: availability.iter().copied().collect(), confirm: true, retry: false,
            outcome: Installed::Finished, installs: 0, prompts: 0, retries: 0 }
    }

    #[test]
    fn installed_runtime_needs_no_installer_or_prompt() {
        let mut setup = fake(&[true]);
        assert!(ensure_runtime(&mut setup).unwrap());
        assert_eq!((setup.installs, setup.prompts), (0, 0));
    }
    #[test]
    fn consent_cancellation_and_installer_cancellation_stop_startup() {
        let mut setup = fake(&[false]); setup.confirm = false;
        assert!(!ensure_runtime(&mut setup).unwrap());
        assert_eq!(setup.installs, 0);
        let mut setup = fake(&[false, false]); setup.outcome = Installed::Cancelled;
        assert!(!ensure_runtime(&mut setup).unwrap());
        assert_eq!((setup.installs, setup.retries), (1, 0));
    }
    #[test]
    fn install_must_make_the_runtime_available_before_startup() {
        let mut setup = fake(&[false, false, true]);
        assert!(ensure_runtime(&mut setup).unwrap());
        assert_eq!((setup.installs, setup.retries), (1, 0));
        let mut setup = fake(&[false, false, false]);
        assert!(!ensure_runtime(&mut setup).unwrap());
        assert_eq!((setup.installs, setup.retries), (1, 1));
    }
    #[test]
    fn retry_and_a_concurrent_install_recheck_before_launching_another_installer() {
        let mut setup = fake(&[false, true]);
        assert!(ensure_runtime(&mut setup).unwrap());
        assert_eq!(setup.installs, 0);
        let mut setup = fake(&[false, false, false, false, true]); setup.retry = true;
        assert!(ensure_runtime(&mut setup).unwrap());
        assert_eq!((setup.installs, setup.retries), (2, 1));
    }
    #[test]
    fn runtime_version_rejects_missing_old_or_preview_channels() {
        for version in ["", "0.0.0.0", "109.0.0.0", "110.0.1530.9", "155.0.4283.62 beta", "155.bad.4283.62"] {
            assert!(!supported_version(version), "{version}");
        }
        for version in ["110.0.1531.0", "155.0.4283.62"] { assert!(supported_version(version)); }
    }
    #[cfg(windows)]
    #[test]
    fn native_loader_probe_works_before_tauri_starts() {
        eprintln!("Supported shared WebView2 available: {}", available().unwrap());
    }
    #[cfg(windows)]
    #[test]
    fn native_installer_launcher_waits_for_and_preserves_child_exit_status() {
        // Only a harmless test process is started; never invoke the real installer.
        let executable = std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32").join("cmd.exe");
        assert_eq!(run_installer_process(&executable, "/d /c exit 42").unwrap(), 42);
    }
}
