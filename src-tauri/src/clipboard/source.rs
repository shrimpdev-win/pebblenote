use std::collections::HashSet;
use std::ffi::{OsString, c_void};
use std::os::windows::ffi::OsStringExt;
use std::path::PathBuf;

use windows::Win32::Foundation::{CloseHandle, HWND};
use windows::Win32::System::Threading::{
    OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GW_CHILD, GW_HWNDNEXT, GetClassNameW, GetForegroundWindow, GetWindow, GetWindowTextW,
    GetWindowThreadProcessId,
};
use windows::core::PWSTR;

/// Apps whose clipboard images count as screen captures (PRD F2-A1).
const CAPTURE_EXES: &[&str] = &["SnippingTool.exe", "ScreenClippingHost.exe", "ScreenSketch.exe", "ShareX.exe", "Greenshot.exe"];

pub(crate) const UWP_FRAME_CLASS: &str = "ApplicationFrameWindow";
pub(crate) const UWP_HOST_EXE: &str = "ApplicationFrameHost.exe";
pub(crate) const UWP_CORE_WINDOW_CLASS: &str = "Windows.UI.Core.CoreWindow";
const MAX_CHILD_WINDOW_SCAN: usize = 512;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ChildWindowInfo {
    pub pid: u32,
    pub class_name: String,
}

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
        self.policy_exe()
            .is_some_and(|e| exes.iter().any(|x| crate::exclusions::same_exe_name(x, e)))
    }

    /// Evaluates the exclusion policy consistently across clipboard reading and delayed ingest.
    /// An unidentifiable source cannot bypass a non-empty exclusion list (fail-closed).
    pub fn exclusion_skip_reason(&self, excluded: &[String]) -> Option<&'static str> {
        if self.policy_exe().is_none() {
            (!excluded.is_empty()).then_some("source_unavailable")
        } else if self.matches_any(excluded) {
            Some("excluded_app")
        } else {
            None
        }
    }
}

pub(crate) fn is_uwp_host_frame(class_name: &str, exe: Option<&str>) -> bool {
    class_name.eq_ignore_ascii_case(UWP_FRAME_CLASS)
        && exe.is_some_and(|e| crate::exclusions::same_exe_name(e, UWP_HOST_EXE))
}

/// Resolves the single unique hosted UWP `Windows.UI.Core.CoreWindow` child process inside an
/// `ApplicationFrameWindow`. Returns `None` when zero or multiple distinct child PIDs exist.
pub(crate) fn resolve_uwp_hosted_pid(frame_pid: u32, children: &[ChildWindowInfo]) -> Option<u32> {
    if frame_pid == 0 {
        return None;
    }
    let mut unique_pid: Option<u32> = None;
    for child in children {
        if child.pid == 0 || child.pid == frame_pid {
            continue;
        }
        if !child.class_name.eq_ignore_ascii_case(UWP_CORE_WINDOW_CLASS) {
            continue;
        }
        match unique_pid {
            None => unique_pid = Some(child.pid),
            Some(existing) if existing == child.pid => {}
            Some(_) => return None,
        }
    }
    unique_pid
}

#[derive(Debug, Default, Clone)]
pub(super) struct ForegroundObservation {
    pub pid: u32,
    pub class_name: String,
    pub exe: Option<String>,
    pub children: Vec<ChildWindowInfo>,
}

/// Identifies the foreground process for an owner-less clipboard copy without reading titles
/// or guessing across ambiguous UWP hosts.
pub(super) fn resolve_ownerless_foreground(
    obs: &ForegroundObservation,
    mut resolve_exe: impl FnMut(u32) -> Option<String>,
) -> WindowInfo {
    let Some(exe) = obs.exe.as_deref() else {
        return WindowInfo { pid: obs.pid, exe: None, title: None };
    };
    if is_uwp_host_frame(&obs.class_name, Some(exe)) {
        let Some(child_pid) = resolve_uwp_hosted_pid(obs.pid, &obs.children) else {
            return WindowInfo { pid: 0, exe: None, title: None };
        };
        let Some(child_exe) = resolve_exe(child_pid) else {
            return WindowInfo { pid: 0, exe: None, title: None };
        };
        if crate::exclusions::same_exe_name(&child_exe, UWP_HOST_EXE) {
            return WindowInfo { pid: 0, exe: None, title: None };
        }
        WindowInfo { pid: child_pid, exe: Some(child_exe), title: None }
    } else {
        WindowInfo { pid: obs.pid, exe: Some(exe.to_string()), title: None }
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
    match owner {
        Some(owner_hwnd) => {
            let owner_info = owner_window_info(HWND(owner_hwnd));
            let foreground_info = if owner_info.exe.is_some()
                && owner_info.title.is_none()
                && !foreground.is_invalid()
            {
                let mut fg_pid = 0u32;
                unsafe { GetWindowThreadProcessId(foreground, Some(&mut fg_pid)) };
                (fg_pid != 0 && fg_pid == owner_info.pid).then(|| WindowInfo {
                    pid: fg_pid,
                    exe: owner_info.exe.clone(),
                    title: window_title(foreground),
                })
            } else {
                None
            };
            resolve(Some(owner_info), foreground_info)
        }
        None => {
            let foreground_info = (!foreground.is_invalid()).then(|| ownerless_foreground_info(foreground));
            resolve(None, foreground_info)
        }
    }
}

/// Source policy. Only the clipboard owner window proves which app copied:
/// - Owner window: its process is the source. When the executable is unknown, no window title
///   is kept. Otherwise, a missing title is filled in from the foreground window only when that
///   window belongs to the same process, so another app's window title is never attached to the clip.
/// - No owner window: the source is unknown and the clip is stored without app and title. The
///   foreground app is kept for the exclusion list alone (`reader::read_consistent` and
///   `ingest::store`): excluded or unidentifiable while a list is set means not recorded,
///   anything else is recorded.
pub(super) fn resolve(owner: Option<WindowInfo>, foreground: Option<WindowInfo>) -> SourceApp {
    let Some(owner) = owner else {
        return SourceApp { ownerless: true, foreground_exe: foreground.and_then(|w| w.exe), ..Default::default() };
    };
    if owner.exe.is_none() {
        return SourceApp::default();
    }
    let title = owner.title.or_else(|| foreground.filter(|w| w.pid != 0 && w.pid == owner.pid).and_then(|w| w.title));
    SourceApp { exe: owner.exe, title, ..Default::default() }
}

fn owner_window_info(hwnd: HWND) -> WindowInfo {
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    let exe = process_exe(pid);
    // Privacy contract: never read a window title when the executable name is unknown.
    let title = if exe.is_some() { window_title(hwnd) } else { None };
    WindowInfo { pid, exe, title }
}

fn ownerless_foreground_info(hwnd: HWND) -> WindowInfo {
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    let class_name = window_class_name(hwnd);
    let exe = process_exe(pid);
    let children = if is_uwp_host_frame(&class_name, exe.as_deref()) {
        enumerate_child_windows(hwnd).unwrap_or_default()
    } else {
        Vec::new()
    };
    let obs = ForegroundObservation { pid, class_name, exe, children };
    resolve_ownerless_foreground(&obs, process_exe)
}

pub(crate) fn window_class_name(hwnd: HWND) -> String {
    let mut buf = [0u16; 128];
    let len = unsafe { GetClassNameW(hwnd, &mut buf) };
    if len > 0 {
        String::from_utf16_lossy(&buf[..len as usize])
    } else {
        String::new()
    }
}

/// Bounded, title-free descendant scan of `parent` via `GW_CHILD` / `GW_HWNDNEXT`.
/// Returns `None` if the cap is exceeded so callers treat incomplete scans as ambiguous.
pub(crate) fn enumerate_child_windows(parent: HWND) -> Option<Vec<ChildWindowInfo>> {
    let mut out = Vec::new();
    let mut stack = Vec::new();
    let mut visited = HashSet::new();
    if let Some(first) = unsafe { GetWindow(parent, GW_CHILD) }.ok().filter(|h| !h.is_invalid()) {
        stack.push(first);
    }
    while let Some(hwnd) = stack.pop() {
        if !visited.insert(hwnd.0 as usize) {
            continue;
        }
        if visited.len() > MAX_CHILD_WINDOW_SCAN {
            return None;
        }
        if let Some(sibling) = unsafe { GetWindow(hwnd, GW_HWNDNEXT) }.ok().filter(|h| !h.is_invalid()) {
            stack.push(sibling);
        }
        if let Some(child) = unsafe { GetWindow(hwnd, GW_CHILD) }.ok().filter(|h| !h.is_invalid()) {
            stack.push(child);
        }
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
        let class_name = window_class_name(hwnd);
        out.push(ChildWindowInfo { pid, class_name });
    }
    Some(out)
}

fn window_title(hwnd: HWND) -> Option<String> {
    let mut buf = [0u16; 256];
    let len = unsafe { GetWindowTextW(hwnd, &mut buf) };
    (len > 0).then(|| String::from_utf16_lossy(&buf[..len as usize]))
}

pub(crate) fn process_image_path(pid: u32) -> Option<PathBuf> {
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
        if len == 0 {
            return None;
        }
        Some(PathBuf::from(OsString::from_wide(&buf[..len as usize])))
    }
}

fn process_exe(pid: u32) -> Option<String> {
    let path = process_image_path(pid)?;
    let text = path.to_string_lossy();
    text.rsplit('\\').next().filter(|s| !s.is_empty()).map(str::to_owned)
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

    #[test]
    fn matches_any_handles_unicode_case_outer_whitespace_exe_casing_and_duplicates() {
        let list = vec![
            "  ÜApp.EXE  ".to_string(),
            " Secret.exe ".to_string(),
            "dup.EXE".to_string(),
            "DUP.exe".to_string(),
            "한글 앱 - 도우미.EXE".to_string(),
        ];
        for exe in ["üapp.exe", "ÜAPP.EXE", "secret.EXE", "dup.exe", "한글 앱 - 도우미.exe"] {
            let src = SourceApp { exe: Some(exe.into()), ..Default::default() };
            assert!(src.matches_any(&list), "should match {exe}");
            assert_eq!(src.exclusion_skip_reason(&list), Some("excluded_app"));
        }
        let other = SourceApp { exe: Some("notes.exe".into()), ..Default::default() };
        assert!(!other.matches_any(&list));
        assert_eq!(other.exclusion_skip_reason(&list), None);
    }

    #[test]
    fn unknown_owner_exe_never_keeps_sensitive_window_title() {
        let unknown_with_title = WindowInfo { pid: 42, exe: None, title: Some("Master Vault - Secret".into()) };
        let front_same_pid = WindowInfo { pid: 42, exe: None, title: Some("Foreground Secret".into()) };
        let resolved = resolve(Some(unknown_with_title), Some(front_same_pid));
        assert_eq!((resolved.exe, resolved.title, resolved.ownerless), (None, None, false));
    }

    #[test]
    fn uwp_ownerless_foreground_resolves_unique_corewindow_child_and_abandons_ambiguous_hosts() {
        let child = |pid: u32, class_name: &str| ChildWindowInfo { pid, class_name: class_name.to_string() };
        let frame = |children: Vec<ChildWindowInfo>| ForegroundObservation {
            pid: 300,
            class_name: UWP_FRAME_CLASS.to_string(),
            exe: Some(UWP_HOST_EXE.to_string()),
            children,
        };
        let lookup = |pid: u32| match pid {
            501 => Some("EnpassUwp.exe".to_string()),
            502 => Some("CalculatorApp.exe".to_string()),
            503 => Some(UWP_HOST_EXE.to_string()),
            _ => None,
        };

        // Single unique CoreWindow child (alongside host chrome and non-CoreWindow children) -> confirmed.
        let unique = resolve_ownerless_foreground(
            &frame(vec![
                child(300, "ApplicationFrameInputSinkWindow"),
                child(501, UWP_CORE_WINDOW_CLASS),
                child(501, UWP_CORE_WINDOW_CLASS),
                child(777, "Chrome_WidgetWin_1"),
            ]),
            lookup,
        );
        assert_eq!((unique.pid, unique.exe.as_deref(), unique.title.as_deref()), (501, Some("EnpassUwp.exe"), None));
        let src = resolve(None, Some(unique));
        assert_eq!(src.policy_exe(), Some("EnpassUwp.exe"));
        assert!(src.matches_any(&["enpassuwp.exe".to_string()]));

        // Zero CoreWindow children -> ambiguous, gives up (never falls back to ApplicationFrameHost.exe).
        let empty = resolve_ownerless_foreground(&frame(vec![child(300, "ApplicationFrameInputSinkWindow")]), lookup);
        assert_eq!((empty.exe.as_deref(), empty.title.as_deref()), (None, None));
        assert_eq!(resolve(None, Some(empty)).exclusion_skip_reason(&["enpassuwp.exe".to_string()]), Some("source_unavailable"));

        // Two distinct CoreWindow child PIDs -> ambiguous, gives up without guessing.
        let ambiguous = resolve_ownerless_foreground(
            &frame(vec![child(501, UWP_CORE_WINDOW_CLASS), child(502, UWP_CORE_WINDOW_CLASS)]),
            lookup,
        );
        assert_eq!((ambiguous.exe, ambiguous.title), (None, None));

        // Unreadable child process or host-typed child -> gives up.
        let unreadable = resolve_ownerless_foreground(&frame(vec![child(999, UWP_CORE_WINDOW_CLASS)]), lookup);
        assert_eq!(unreadable.exe, None);
        let nested_host = resolve_ownerless_foreground(&frame(vec![child(503, UWP_CORE_WINDOW_CLASS)]), lookup);
        assert_eq!(nested_host.exe, None);

        // Ordinary non-UWP foreground window is unaffected and never collects a title.
        let normal = resolve_ownerless_foreground(
            &ForegroundObservation {
                pid: 800,
                class_name: "Notepad".to_string(),
                exe: Some("notepad.exe".to_string()),
                children: Vec::new(),
            },
            lookup,
        );
        assert_eq!((normal.pid, normal.exe.as_deref(), normal.title), (800, Some("notepad.exe"), None));
    }
}
