use std::ffi::c_void;

use windows::Win32::Foundation::{CloseHandle, HWND};
use windows::Win32::System::Threading::{
    OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
};
use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowTextW, GetWindowThreadProcessId};
use windows::core::PWSTR;

/// Apps whose clipboard images count as screen captures (PRD F2-A1).
const CAPTURE_EXES: &[&str] = &["SnippingTool.exe", "ScreenClippingHost.exe", "ScreenSketch.exe", "ShareX.exe", "Greenshot.exe"];

#[derive(Debug, Default, Clone)]
pub struct SourceApp {
    /// App stored with the clip: the process of the clipboard owner window, never a guess.
    pub exe: Option<String>,
    pub title: Option<String>,
    /// True when no window owns the clipboard (e.g. the PrtSc key). The source is then
    /// unknown and the clip is stored without app and title.
    pub ownerless: bool,
    /// Foreground app of an owner-less clip. Only the exclusion list looks at it; it is never stored.
    pub foreground_exe: Option<String>,
}

impl SourceApp {
    pub fn is_capture_tool(&self) -> bool {
        self.exe.as_deref().is_some_and(|e| CAPTURE_EXES.iter().any(|c| c.eq_ignore_ascii_case(e)))
    }

    /// The app the exclusion list is checked against: the clipboard owner, or the foreground
    /// app when no window owns the clipboard.
    pub fn policy_exe(&self) -> Option<&str> {
        if self.ownerless { self.foreground_exe.as_deref() } else { self.exe.as_deref() }
    }

    pub fn matches_any(&self, exes: &[String]) -> bool {
        self.policy_exe().is_some_and(|e| exes.iter().any(|x| x.eq_ignore_ascii_case(e)))
    }
}

/// What Windows reports about one window. `pid` is 0 when the process is not known.
#[derive(Debug, Default, Clone)]
pub(super) struct WindowInfo {
    pub pid: u32,
    pub exe: Option<String>,
    pub title: Option<String>,
}

/// Resolves the app that put data on the clipboard from the clipboard owner window and the
/// foreground window; [`resolve`] decides what each of them may contribute.
pub fn detect(owner: Option<*mut c_void>) -> SourceApp {
    let foreground = unsafe { GetForegroundWindow() };
    resolve(owner.map(|hwnd| window_info(HWND(hwnd))), (!foreground.is_invalid()).then(|| window_info(foreground)))
}

/// Source policy. Only the clipboard owner window proves which app copied:
/// - Owner window: its process is the source. A missing title is filled in from the foreground
///   window only when that window belongs to the same process; otherwise the title stays empty,
///   so another app's window title is never attached to the clip.
/// - No owner window: the source is unknown and the clip is stored without app and title. The
///   foreground app is kept for the exclusion list alone (`reader::read_consistent`): excluded
///   or unidentifiable while a list is set means not recorded, anything else is recorded.
pub(super) fn resolve(owner: Option<WindowInfo>, foreground: Option<WindowInfo>) -> SourceApp {
    let Some(owner) = owner else {
        return SourceApp { ownerless: true, foreground_exe: foreground.and_then(|w| w.exe), ..Default::default() };
    };
    let title = owner.title.or_else(|| foreground.filter(|w| w.pid != 0 && w.pid == owner.pid).and_then(|w| w.title));
    SourceApp { exe: owner.exe, title, ..Default::default() }
}

fn window_info(hwnd: HWND) -> WindowInfo {
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    WindowInfo { pid, exe: process_exe(pid), title: window_title(hwnd) }
}

fn window_title(hwnd: HWND) -> Option<String> {
    let mut buf = [0u16; 256];
    let len = unsafe { GetWindowTextW(hwnd, &mut buf) };
    (len > 0).then(|| String::from_utf16_lossy(&buf[..len as usize]))
}

fn process_exe(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len);
        let _ = CloseHandle(handle);
        ok.ok()?;
        let path = String::from_utf16_lossy(&buf[..len as usize]);
        path.rsplit('\\').next().map(str::to_owned)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn window(pid: u32, exe: &str, title: Option<&str>) -> WindowInfo {
        WindowInfo { pid, exe: Some(exe.into()), title: title.map(str::to_owned) }
    }
    fn excluded() -> Vec<String> { vec!["secret.exe".into()] }

    #[test]
    fn missing_owner_title_is_filled_only_from_a_foreground_window_of_the_same_process() {
        let secret_front = || Some(window(20, "secret.exe", Some("Vault - Secret")));
        // Allowed app copies through a title-less helper window while the excluded app is in front.
        let other = resolve(Some(window(10, "notes.exe", None)), secret_front());
        assert_eq!((other.exe.as_deref(), other.title.as_deref(), other.ownerless), (Some("notes.exe"), None, false));
        assert!(!other.matches_any(&excluded()));
        // Same executable name in another process is still another process.
        assert_eq!(resolve(Some(window(10, "notes.exe", None)), Some(window(11, "notes.exe", Some("Other")))).title, None);
        // The helper's own process is in front: its visible title describes the copy.
        let same = resolve(Some(window(10, "notes.exe", None)), Some(window(10, "notes.exe", Some("List - Notes"))));
        assert_eq!((same.exe.as_deref(), same.title.as_deref()), (Some("notes.exe"), Some("List - Notes")));
        // An owner title is used as it is.
        let own = resolve(Some(window(10, "notes.exe", Some("Own title"))), secret_front());
        assert_eq!(own.title.as_deref(), Some("Own title"));
        // Unknown process ids never count as the same process.
        let unknown = WindowInfo { pid: 0, exe: None, title: None };
        assert_eq!(resolve(Some(unknown), Some(WindowInfo { pid: 0, exe: None, title: Some("Front".into()) })).title, None);
        assert_eq!(resolve(Some(window(10, "notes.exe", None)), None).title, None);
    }

    #[test]
    fn ownerless_clip_has_no_app_or_title_and_only_lends_the_foreground_app_to_the_exclusion_check() {
        let allowed = resolve(None, Some(window(10, "notes.exe", Some("List - Notes"))));
        assert!(allowed.ownerless && allowed.exe.is_none() && allowed.title.is_none());
        assert_eq!(allowed.policy_exe(), Some("notes.exe"));
        assert!(!allowed.matches_any(&excluded()) && !allowed.is_capture_tool());

        let blocked = resolve(None, Some(window(20, "Secret.EXE", Some("Vault - Secret"))));
        assert!(blocked.ownerless && blocked.exe.is_none() && blocked.title.is_none());
        assert!(blocked.matches_any(&excluded()));

        let nothing_in_front = resolve(None, None);
        assert!(nothing_in_front.ownerless && nothing_in_front.policy_exe().is_none());

        // With an owner the foreground app plays no part in the exclusion check.
        let owned = resolve(Some(window(10, "notes.exe", None)), Some(window(20, "secret.exe", None)));
        assert_eq!(owned.policy_exe(), Some("notes.exe"));
        let owned_secret = resolve(Some(window(20, "secret.exe", None)), Some(window(10, "notes.exe", Some("List"))));
        assert!(owned_secret.matches_any(&excluded()) && owned_secret.title.is_none());
    }
}
