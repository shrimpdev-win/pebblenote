//! App exclusion candidates, local `.exe`/`.lnk` picker, and atomic exclusion updates.
//!
//! Privacy contract: never collect, log, store, or return window titles, document names,
//! clip bodies, PIDs, full filesystem paths, or command-line arguments.

use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf, Prefix};

use r2d2_sqlite::rusqlite::Connection;
use serde::Serialize;
use tauri::{AppHandle, Manager, WebviewWindow};

use crate::db::{clips, settings};
use crate::error::{AppError, AppResult};
use crate::i18n::{self, Lang, t};
use crate::state::AppState;

const MAX_EXE_CHARS: usize = 255;
const MAX_DISPLAY_NAME_CHARS: usize = 80;
const MAX_RUNNING_CANDIDATES: usize = 64;
const MAX_RECENT_CANDIDATES: usize = 24;
const MAX_RECENT_SCAN_ROWS: usize = 5000;
const MAX_SHORTCUT_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_VERSION_INFO_BYTES: usize = 4 * 1024 * 1024;

/// Windows system shell window classes excluded from running app candidates.
const SYSTEM_WINDOW_CLASSES: &[&str] = &[
    "Shell_TrayWnd",
    "Shell_SecondaryTrayWnd",
    "Progman",
    "WorkerW",
    "Windows.UI.Core.CoreWindow",
    "ApplicationManager_ImmersiveShellWindow",
    "NotifyIconOverflowWindow",
    "TaskListThumbnailWnd",
    "MultitaskingViewFrame",
    "ForegroundStaging",
    "EdgeUiInputTopWndClass",
    "XamlExplorerHostIslandWindow",
    "TopLevelWindowForOverflowXamlIsland",
    "Shell_InputSwitchTopLevelWindow",
    "Shell_InputSwitchDismissOverlayWindow",
];

/// Windows system/infrastructure hosts excluded from running app candidates.
const SYSTEM_EXES: &[&str] = &[
    "ApplicationFrameHost.exe",
    "TextInputHost.exe",
    "InputApp.exe",
    "ShellExperienceHost.exe",
    "StartMenuExperienceHost.exe",
    "SearchHost.exe",
    "SearchApp.exe",
    "SearchUI.exe",
    "LockApp.exe",
    "ShellHost.exe",
    "SystemSettingsBroker.exe",
    "RuntimeBroker.exe",
    "WidgetService.exe",
    "Widgets.exe",
    "SecurityHealthSystray.exe",
    "CrossDeviceResume.exe",
    "dwm.exe",
    "csrss.exe",
    "winlogon.exe",
    "sihost.exe",
    "ctfmon.exe",
    "taskhostw.exe",
    "conhost.exe",
];

const RESERVED_WIN_STEMS: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExclusionCandidate {
    pub exe: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExclusionCandidates {
    pub running: Vec<ExclusionCandidate>,
    pub recent: Vec<ExclusionCandidate>,
}

/// Only the settings window may list running/recent app candidates or open the app picker.
fn authorize_settings_only(window_label: &str) -> AppResult<()> {
    if window_label == crate::panels::SETTINGS {
        Ok(())
    } else {
        Err(AppError::Other(t("err.windowNotAllowed")))
    }
}

/// Settings may add or remove exclusions; the clipboard flyout may only add exclusions.
fn authorize_exclusion_mutation(window_label: &str, excluded: bool) -> AppResult<()> {
    match window_label {
        label if label == crate::panels::SETTINGS => Ok(()),
        label if label == crate::flyout::LABEL && excluded => Ok(()),
        _ => Err(AppError::Other(t("err.windowNotAllowed"))),
    }
}

fn ends_with_exe_ascii(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes.len() >= 4 && bytes[bytes.len() - 4..].eq_ignore_ascii_case(b".exe")
}

/// Compares two executable names ignoring surrounding whitespace and case.
/// Uses zero-allocation ASCII comparison in the common case and Unicode lowercasing otherwise.
pub(crate) fn same_exe_name(a: &str, b: &str) -> bool {
    let a = a.trim();
    let b = b.trim();
    if a.is_empty() || b.is_empty() {
        return false;
    }
    if a.is_ascii() && b.is_ascii() {
        return a.eq_ignore_ascii_case(b);
    }
    a.chars()
        .flat_map(char::to_lowercase)
        .eq(b.chars().flat_map(char::to_lowercase))
}

/// Canonical case-folded lookup key consistent with [`same_exe_name`].
pub(crate) fn exe_key(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_ascii() {
        trimmed.to_ascii_lowercase()
    } else {
        trimmed.chars().flat_map(char::to_lowercase).collect()
    }
}

fn is_cli_flag_token(tok: &str) -> bool {
    tok.starts_with("--")
        || tok
            .strip_prefix('-')
            .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphabetic()))
}

/// Validates and normalizes an executable basename (`basename.exe`).
/// Accepts valid Windows filenames (including Korean, spaces, `&`, parentheses, apostrophes,
/// and hyphens) while rejecting paths, traversal, CLI arguments, control/Win32-invalid characters,
/// reserved device names, empty stems, and non-`.exe` names.
pub(crate) fn normalize_exe_name(raw: &str) -> AppResult<String> {
    let invalid = || AppError::Other(t("err.invalidExcludedApp"));
    if raw.chars().any(char::is_control) {
        return Err(invalid());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().count() > MAX_EXE_CHARS {
        return Err(invalid());
    }
    if trimmed.contains("..") {
        return Err(invalid());
    }
    // Reject only Win32-forbidden path/filename/wildcard characters.
    if trimmed
        .chars()
        .any(|c| matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
    {
        return Err(invalid());
    }
    if trimmed.len() <= 4 || !ends_with_exe_ascii(trimmed) {
        return Err(invalid());
    }
    let stem = &trimmed[..trimmed.len() - 4];
    if stem.is_empty()
        || stem.starts_with('.')
        || stem.ends_with('.')
        || stem.ends_with(char::is_whitespace)
        || stem.trim().is_empty()
    {
        return Err(invalid());
    }
    // Reject embedded CLI flags or chained executable tokens without allocating a token Vec.
    let mut tokens = stem.split_whitespace();
    if let Some(first) = tokens.next() {
        let mut has_more = false;
        for tok in tokens {
            has_more = true;
            if ends_with_exe_ascii(tok) || is_cli_flag_token(tok) {
                return Err(invalid());
            }
        }
        if has_more && ends_with_exe_ascii(first) {
            return Err(invalid());
        }
    }
    if RESERVED_WIN_STEMS
        .iter()
        .any(|reserved| reserved.eq_ignore_ascii_case(stem))
    {
        return Err(invalid());
    }
    Ok(format!("{stem}.exe"))
}

fn exe_stem(exe: &str) -> String {
    let stem = if exe.len() > 4 && ends_with_exe_ascii(exe) {
        &exe[..exe.len() - 4]
    } else {
        exe
    };
    sanitize_display_name(stem).unwrap_or_else(|| exe.to_string())
}

fn sanitize_display_name(raw: &str) -> Option<String> {
    let mut normalized = String::new();
    let mut prev_space = true;
    for ch in raw.chars() {
        if ch.is_control() || ch.is_whitespace() {
            if !prev_space {
                normalized.push(' ');
                prev_space = true;
            }
        } else {
            normalized.push(ch);
            prev_space = false;
        }
        if normalized.chars().count() >= MAX_DISPLAY_NAME_CHARS {
            break;
        }
    }
    let trimmed = normalized.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

fn is_system_window_class(class_name: &str) -> bool {
    SYSTEM_WINDOW_CLASSES
        .iter()
        .any(|c| c.eq_ignore_ascii_case(class_name))
}

fn is_system_exe(exe: &str) -> bool {
    SYSTEM_EXES.iter().any(|s| same_exe_name(s, exe))
}

fn is_self_exe(exe: &str, self_exe: Option<&str>) -> bool {
    self_exe.is_some_and(|own| same_exe_name(own, exe))
}

fn current_process_exe_name() -> Option<String> {
    let path = std::env::current_exe().ok()?;
    let name = path.file_name()?.to_str()?;
    normalize_exe_name(name).ok()
}

fn is_verbatim_disk_text(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes.len() >= 7
        && bytes.starts_with(br#"\\?\"#)
        && bytes[4].is_ascii_alphabetic()
        && bytes[5] == b':'
        && bytes[6] == b'\\'
}

/// Only local drive-rooted absolute paths are accepted (`C:\...` or `\\?\C:\...`).
/// UNC shares, relative paths, device namespaces, and parent-dir traversals are rejected.
fn is_local_disk_path(path: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt;

    let mut components = path.components();
    let Some(Component::Prefix(prefix)) = components.next() else {
        return false;
    };
    let is_verbatim = match prefix.kind() {
        Prefix::Disk(_) => false,
        Prefix::VerbatimDisk(_) => true,
        _ => return false,
    };
    if !matches!(components.next(), Some(Component::RootDir)) {
        return false;
    }
    if is_verbatim {
        // `Path::components` drops interior `.` segments, so check raw verbatim segments too.
        let wide: Vec<u16> = path.as_os_str().encode_wide().collect();
        let dot = [u16::from(b'.')];
        let dot_dot = [u16::from(b'.'), u16::from(b'.')];
        if wide.get(7..).is_none_or(|rest| {
            rest.split(|&c| c == u16::from(b'\\'))
                .any(|seg| seg == dot || seg == dot_dot)
        }) {
            return false;
        }
    }
    for component in components {
        match component {
            Component::ParentDir => return false,
            Component::Normal(seg) if is_verbatim && (seg == ".." || seg == ".") => return false,
            _ => {}
        }
    }
    true
}

fn is_unc_or_network_text(text: &str) -> bool {
    let trimmed = text.trim();
    if is_verbatim_disk_text(trimmed) {
        return false;
    }
    trimmed.starts_with(r"\\") || trimmed.starts_with("//")
}

fn local_disk_drive_letter(path: &Path) -> Option<char> {
    let Component::Prefix(prefix) = path.components().next()? else {
        return None;
    };
    match prefix.kind() {
        Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => Some(letter as char),
        _ => None,
    }
}

/// Confirms the drive letter is a mounted local drive (rejecting `DRIVE_REMOTE` network drives
/// and unknown/unmounted letters before touching the filesystem).
fn is_mounted_local_drive(path: &Path) -> bool {
    use windows::Win32::Storage::FileSystem::GetDriveTypeW;
    use windows::core::HSTRING;

    let Some(drive) = local_disk_drive_letter(path) else {
        return false;
    };
    let root = HSTRING::from(format!("{drive}:\\"));
    // Win32 GetDriveTypeW: 2=DRIVE_REMOVABLE, 3=DRIVE_FIXED, 5=DRIVE_CDROM, 6=DRIVE_RAMDISK.
    // 0=DRIVE_UNKNOWN, 1=DRIVE_NO_ROOT_DIR, 4=DRIVE_REMOTE are rejected.
    matches!(unsafe { GetDriveTypeW(&root) }, 2 | 3 | 5 | 6)
}

fn validate_local_path_text(raw: &str) -> AppResult<PathBuf> {
    let invalid = || AppError::Other(t("err.shortcutTargetInvalid"));
    if raw.chars().any(char::is_control) {
        return Err(invalid());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() || is_unc_or_network_text(trimmed) {
        return Err(invalid());
    }
    let is_verbatim = is_verbatim_disk_text(trimmed);
    let body = if is_verbatim { &trimmed[4..] } else { trimmed };
    if is_verbatim && body.contains('/') {
        return Err(invalid());
    }
    let body_bytes = body.as_bytes();
    if body_bytes.len() < 3 || !body_bytes[0].is_ascii_alphabetic() || body_bytes[1] != b':' {
        return Err(invalid());
    }
    if body[2..].contains(':')
        || body
            .chars()
            .any(|c| matches!(c, '"' | '<' | '>' | '|' | '*' | '?'))
    {
        return Err(invalid());
    }
    let path = PathBuf::from(trimmed);
    if !is_local_disk_path(&path) {
        return Err(invalid());
    }
    Ok(path)
}

#[derive(Debug, Clone)]
struct ObservedWindow {
    pid: u32,
    visible: bool,
    cloaked: bool,
    tool_window: bool,
    no_activate: bool,
    app_window: bool,
    has_owner: bool,
    iconic: bool,
    empty_rect: bool,
    class_name: String,
    child_windows: Vec<crate::clipboard::source::ChildWindowInfo>,
}

fn should_include_window(window: &ObservedWindow, self_pid: u32) -> bool {
    if !window.visible || window.cloaked {
        return false;
    }
    if !window.app_window && (window.tool_window || window.no_activate || window.has_owner) {
        return false;
    }
    if !window.iconic && window.empty_rect {
        return false;
    }
    if is_system_window_class(&window.class_name) {
        return false;
    }
    window.pid != 0 && window.pid != self_pid
}

fn collect_running_candidates_with(
    windows: impl IntoIterator<Item = ObservedWindow>,
    self_pid: u32,
    self_exe: Option<&str>,
    mut resolve_process: impl FnMut(u32) -> Option<(String, Option<PathBuf>)>,
    mut resolve_description: impl FnMut(&Path) -> Option<String>,
) -> Vec<ExclusionCandidate> {
    let mut seen_pids = HashSet::new();
    let mut seen_exes = HashSet::new();
    let mut uwp_host_pids: HashMap<u32, bool> = HashMap::new();
    let mut out = Vec::new();

    for window in windows {
        if !should_include_window(&window, self_pid) {
            continue;
        }
        let is_uwp_frame = window
            .class_name
            .eq_ignore_ascii_case(crate::clipboard::source::UWP_FRAME_CLASS);
        let mut resolved_non_host: Option<(String, Option<PathBuf>)> = None;
        let is_host = if is_uwp_frame {
            match uwp_host_pids.get(&window.pid).copied() {
                Some(known) => known,
                None => {
                    let Some((exe, path)) = resolve_process(window.pid) else {
                        uwp_host_pids.insert(window.pid, false);
                        seen_pids.insert(window.pid);
                        continue;
                    };
                    let host = same_exe_name(&exe, crate::clipboard::source::UWP_HOST_EXE);
                    uwp_host_pids.insert(window.pid, host);
                    if !host {
                        resolved_non_host = Some((exe, path));
                    }
                    host
                }
            }
        } else {
            false
        };

        let (raw_exe, local_path) = if is_host {
            let Some(child_pid) =
                crate::clipboard::source::resolve_uwp_hosted_pid(window.pid, &window.child_windows)
            else {
                continue;
            };
            if child_pid == self_pid || !seen_pids.insert(child_pid) {
                continue;
            }
            let Some((child_exe, child_path)) = resolve_process(child_pid) else {
                continue;
            };
            if same_exe_name(&child_exe, crate::clipboard::source::UWP_HOST_EXE) {
                continue;
            }
            (child_exe, child_path)
        } else {
            if !seen_pids.insert(window.pid) {
                continue;
            }
            let Some(proc_info) = resolved_non_host.or_else(|| resolve_process(window.pid)) else {
                continue;
            };
            proc_info
        };

        let Ok(exe) = normalize_exe_name(&raw_exe) else {
            continue;
        };
        if is_self_exe(&exe, self_exe) || is_system_exe(&exe) {
            continue;
        }
        if !seen_exes.insert(exe_key(&exe)) {
            continue;
        }
        let name = local_path
            .as_deref()
            .filter(|p| is_local_disk_path(p))
            .and_then(&mut resolve_description)
            .and_then(|desc| sanitize_display_name(&desc))
            .unwrap_or_else(|| exe_stem(&exe));
        out.push(ExclusionCandidate { exe, name });
        if out.len() >= MAX_RUNNING_CANDIDATES {
            break;
        }
    }

    out.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| exe_key(&a.exe).cmp(&exe_key(&b.exe)))
    });
    out
}

fn enumerate_visible_windows() -> Vec<ObservedWindow> {
    use windows::Win32::Foundation::{HWND, LPARAM, RECT, TRUE};
    use windows::Win32::Graphics::Dwm::{DWMWA_CLOAKED, DwmGetWindowAttribute};
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GW_OWNER, GWL_EXSTYLE, GetWindow, GetWindowLongW, GetWindowRect,
        GetWindowThreadProcessId, IsIconic, IsWindowVisible, WS_EX_APPWINDOW, WS_EX_NOACTIVATE,
        WS_EX_TOOLWINDOW,
    };
    use windows::core::BOOL;

    struct EnumState {
        windows: Vec<ObservedWindow>,
        seen_pids: HashSet<u32>,
        self_pid: u32,
    }

    unsafe extern "system" fn callback(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let state = unsafe { &mut *(lparam.0 as *mut EnumState) };
        if !unsafe { IsWindowVisible(hwnd) }.as_bool() {
            return TRUE;
        }
        let mut cloaked = 0u32;
        let cloaked_ok = unsafe {
            DwmGetWindowAttribute(
                hwnd,
                DWMWA_CLOAKED,
                (&mut cloaked as *mut u32).cast(),
                std::mem::size_of::<u32>() as u32,
            )
        }
        .is_ok();
        let ex_style = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) } as u32;
        let has_owner = unsafe { GetWindow(hwnd, GW_OWNER) }.is_ok_and(|owner| !owner.is_invalid());
        let iconic = unsafe { IsIconic(hwnd) }.as_bool();
        let mut rect = RECT::default();
        let empty_rect = unsafe { GetWindowRect(hwnd, &mut rect) }.is_ok()
            && (rect.right <= rect.left || rect.bottom <= rect.top);
        let class_name = crate::clipboard::source::window_class_name(hwnd);
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };

        // Never call GetWindowTextW: window titles and document names must never be collected.
        let mut observed = ObservedWindow {
            pid,
            visible: true,
            cloaked: cloaked_ok && cloaked != 0,
            tool_window: (ex_style & WS_EX_TOOLWINDOW.0) != 0,
            no_activate: (ex_style & WS_EX_NOACTIVATE.0) != 0,
            app_window: (ex_style & WS_EX_APPWINDOW.0) != 0,
            has_owner,
            iconic,
            empty_rect,
            class_name,
            child_windows: Vec::new(),
        };
        if should_include_window(&observed, state.self_pid) {
            let is_uwp_frame = observed
                .class_name
                .eq_ignore_ascii_case(crate::clipboard::source::UWP_FRAME_CLASS);
            if is_uwp_frame {
                // Multiple UWP windows share one ApplicationFrameHost.exe PID; inspect child CoreWindows.
                if state.windows.len() < MAX_RUNNING_CANDIDATES * 4 {
                    observed.child_windows =
                        crate::clipboard::source::enumerate_child_windows(hwnd).unwrap_or_default();
                    state.windows.push(observed);
                }
            } else if state.seen_pids.insert(pid) {
                state.windows.push(observed);
            }
        }
        TRUE
    }

    let mut state = EnumState {
        windows: Vec::new(),
        seen_pids: HashSet::new(),
        self_pid: std::process::id(),
    };
    let _ = unsafe {
        EnumWindows(
            Some(callback),
            LPARAM((&mut state as *mut EnumState) as isize),
        )
    };
    state.windows
}

fn preferred_lang_id() -> u16 {
    match i18n::current() {
        Lang::Ko => 0x0412,
        Lang::En => 0x0409,
        Lang::Ja => 0x0411,
        Lang::ZhCn => 0x0804,
        Lang::ZhTw => 0x0404,
    }
}

/// Reads PE `FileDescription` (falling back to `ProductName`) from a local executable without
/// loading or executing it. Returns `None` for missing, non-local, or unversioned files.
fn local_file_description(path: &Path) -> Option<String> {
    use windows::Win32::Storage::FileSystem::{
        GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW,
    };
    use windows::core::HSTRING;

    if !is_local_disk_path(path)
        || !is_mounted_local_drive(path)
        || !std::fs::metadata(path).is_ok_and(|m| m.is_file())
    {
        return None;
    }
    let wide_path = HSTRING::from(path.as_os_str());
    let size = unsafe { GetFileVersionInfoSizeW(&wide_path, None) } as usize;
    if size == 0 || size > MAX_VERSION_INFO_BYTES {
        return None;
    }
    let mut buf = vec![0u8; size];
    if unsafe { GetFileVersionInfoW(&wide_path, None, size as u32, buf.as_mut_ptr().cast()) }
        .is_err()
    {
        return None;
    }

    let mut translations: Vec<(u16, u16)> = Vec::new();
    let mut trans_ptr: *mut std::ffi::c_void = std::ptr::null_mut();
    let mut trans_bytes = 0u32;
    let trans_key = HSTRING::from(r"\VarFileInfo\Translation");
    if unsafe {
        VerQueryValueW(
            buf.as_ptr().cast(),
            &trans_key,
            &mut trans_ptr,
            &mut trans_bytes,
        )
    }
    .as_bool()
        && !trans_ptr.is_null()
        && trans_bytes >= 4
    {
        let start = buf.as_ptr() as usize;
        let ptr_addr = trans_ptr as usize;
        let byte_len = trans_bytes as usize;
        if ptr_addr >= start && ptr_addr.saturating_add(byte_len) <= start.saturating_add(buf.len())
        {
            let count = byte_len / 4;
            let raw = unsafe { std::slice::from_raw_parts(trans_ptr as *const u8, count * 4) };
            for &pair in raw.as_chunks::<4>().0 {
                let lang = u16::from_le_bytes([pair[0], pair[1]]);
                let cp = u16::from_le_bytes([pair[2], pair[3]]);
                translations.push((lang, cp));
            }
        }
    }

    let pref = preferred_lang_id();
    translations.sort_by_key(|(lang, _)| {
        if *lang == pref {
            0
        } else if *lang == 0x0409 {
            1
        } else {
            2
        }
    });
    for fallback in [(pref, 0x04B0), (0x0409, 0x04B0), (0x0000, 0x04B0)] {
        if !translations.contains(&fallback) {
            translations.push(fallback);
        }
    }

    let query_string = |lang: u16, cp: u16, field: &str| -> Option<String> {
        let sub_block = HSTRING::from(format!(r"\StringFileInfo\{lang:04x}{cp:04x}\{field}"));
        let mut ptr: *mut std::ffi::c_void = std::ptr::null_mut();
        let mut chars = 0u32;
        if !unsafe { VerQueryValueW(buf.as_ptr().cast(), &sub_block, &mut ptr, &mut chars) }
            .as_bool()
            || ptr.is_null()
            || chars == 0
        {
            return None;
        }
        let start = buf.as_ptr() as usize;
        let ptr_addr = ptr as usize;
        let byte_len = (chars as usize).checked_mul(2)?;
        if ptr_addr < start || ptr_addr.saturating_add(byte_len) > start.saturating_add(buf.len()) {
            return None;
        }
        let raw_bytes = unsafe { std::slice::from_raw_parts(ptr as *const u8, byte_len) };
        let units: Vec<u16> = raw_bytes
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .take_while(|&u| u != 0)
            .collect();
        let text = String::from_utf16_lossy(&units);
        sanitize_display_name(&text)
    };

    for field in ["FileDescription", "ProductName"] {
        for &(lang, cp) in &translations {
            if let Some(name) = query_string(lang, cp, field) {
                return Some(name);
            }
        }
    }
    None
}

fn enumerate_running_candidates(self_exe: Option<&str>) -> Vec<ExclusionCandidate> {
    let windows = enumerate_visible_windows();
    collect_running_candidates_with(
        windows,
        std::process::id(),
        self_exe,
        |pid| {
            let path = crate::clipboard::source::process_image_path(pid)?;
            let exe = path.file_name()?.to_str()?.to_string();
            Some((exe, Some(path)))
        },
        local_file_description,
    )
}

fn build_recent_candidates(
    conn: &Connection,
    running: &[ExclusionCandidate],
    self_exe: Option<&str>,
    limit: usize,
) -> AppResult<Vec<ExclusionCandidate>> {
    let running_names: HashMap<String, &str> = running
        .iter()
        .map(|candidate| (exe_key(&candidate.exe), candidate.name.as_str()))
        .collect();
    let exes = clips::recent_source_exes(conn, limit, MAX_RECENT_SCAN_ROWS, |raw| {
        let exe = normalize_exe_name(raw).ok()?;
        if is_self_exe(&exe, self_exe) {
            return None;
        }
        Some(exe)
    })?;
    Ok(exes
        .into_iter()
        .map(|exe| {
            let name = running_names
                .get(&exe_key(&exe))
                .map(|s| (*s).to_string())
                .unwrap_or_else(|| exe_stem(&exe));
            ExclusionCandidate { exe, name }
        })
        .collect())
}

/// Extracts only the local `.exe` target path from a `.lnk` file via `IShellLinkW` + `IPersistFile`.
/// Never executes, opens, resolves over network/search, or reads shortcut arguments.
fn read_shell_link_target(lnk_path: &Path) -> AppResult<PathBuf> {
    let lnk_path = lnk_path.to_path_buf();
    let handle = std::thread::Builder::new()
        .name("shortcut-target".into())
        .spawn(move || read_shell_link_target_sta(&lnk_path))?;
    handle
        .join()
        .map_err(|_| AppError::Other(t("err.shortcutTargetInvalid")))?
}

fn read_shell_link_target_sta(lnk_path: &Path) -> AppResult<PathBuf> {
    use windows::Win32::System::Com::{
        CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
        CoUninitialize, IPersistFile, STGM_READ,
    };
    use windows::Win32::UI::Shell::{IShellLinkW, SLGP_RAWPATH, ShellLink};
    use windows::core::{HSTRING, Interface};

    struct StaGuard(bool);
    impl Drop for StaGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    let _sta = StaGuard(unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok());
    let invalid = || AppError::Other(t("err.shortcutTargetInvalid"));
    let link: IShellLinkW = unsafe { CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER) }
        .map_err(|_| invalid())?;
    let persist: IPersistFile = link.cast().map_err(|_| invalid())?;
    unsafe { persist.Load(&HSTRING::from(lnk_path.as_os_str()), STGM_READ) }
        .map_err(|_| invalid())?;

    let read_path = |flags: u32| -> AppResult<String> {
        let mut buf = [0u16; 4096];
        // Never call IShellLinkW::Resolve or GetArguments.
        unsafe { link.GetPath(&mut buf, std::ptr::null_mut(), flags) }.map_err(|_| invalid())?;
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        Ok(String::from_utf16_lossy(&buf[..end]).trim().to_string())
    };

    let raw = read_path(SLGP_RAWPATH.0 as u32)?;
    if !raw.is_empty() {
        if raw.chars().any(char::is_control) || is_unc_or_network_text(&raw) || raw.contains("..") {
            return Err(invalid());
        }
        if !raw.contains('%') {
            return validate_local_path_text(&raw);
        }
    }
    let expanded = read_path(0)?;
    if expanded.is_empty() {
        return Err(invalid());
    }
    validate_local_path_text(&expanded)
}

/// Resolves an existing local disk file to its canonical long path, expanding 8.3 short names
/// and rejecting symlinks or reparse points that redirect to UNC or network drives.
fn resolve_existing_local_file(path: &Path, err_key: &str) -> AppResult<PathBuf> {
    let fail = || AppError::Other(t(err_key));
    if !is_local_disk_path(path) || !is_mounted_local_drive(path) {
        return Err(fail());
    }
    let meta = std::fs::metadata(path).map_err(|_| fail())?;
    if !meta.is_file() {
        return Err(fail());
    }
    let canonical = std::fs::canonicalize(path).map_err(|_| fail())?;
    if !is_local_disk_path(&canonical) || !is_mounted_local_drive(&canonical) {
        return Err(fail());
    }
    Ok(canonical)
}

/// Validates a picked local `.exe` or `.lnk` file and returns only the sanitized `basename.exe`.
fn resolve_picked_app_path(path: &Path) -> AppResult<String> {
    let invalid = || AppError::Other(t("err.invalidExcludedApp"));
    let raw_str = path.to_str().ok_or_else(invalid)?;
    if raw_str.chars().any(char::is_control)
        || is_unc_or_network_text(raw_str)
        || !is_local_disk_path(path)
        || !is_mounted_local_drive(path)
    {
        return Err(invalid());
    }
    let meta = std::fs::metadata(path).map_err(|_| invalid())?;
    if !meta.is_file() {
        return Err(invalid());
    }
    let canonical = std::fs::canonicalize(path).map_err(|_| invalid())?;
    if !is_local_disk_path(&canonical) || !is_mounted_local_drive(&canonical) {
        return Err(invalid());
    }
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or_default();
    if ext.eq_ignore_ascii_case("exe") {
        let canonical_ext = canonical
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or_default();
        if !canonical_ext.eq_ignore_ascii_case("exe") {
            return Err(invalid());
        }
        let name = canonical
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(invalid)?;
        return normalize_exe_name(name);
    }
    if ext.eq_ignore_ascii_case("lnk") {
        if meta.len() == 0 || meta.len() > MAX_SHORTCUT_FILE_BYTES {
            return Err(AppError::Other(t("err.shortcutTargetInvalid")));
        }
        let target = read_shell_link_target(path)?;
        let canonical_target = resolve_existing_local_file(&target, "err.shortcutTargetInvalid")?;
        let target_ext = canonical_target
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or_default();
        if !target_ext.eq_ignore_ascii_case("exe") {
            return Err(AppError::Other(t("err.shortcutTargetInvalid")));
        }
        let name = canonical_target
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| AppError::Other(t("err.shortcutTargetInvalid")))?;
        return normalize_exe_name(name)
            .map_err(|_| AppError::Other(t("err.shortcutTargetInvalid")));
    }
    Err(invalid())
}

fn resolve_picked_option(picked: Option<PathBuf>) -> AppResult<Option<String>> {
    match picked {
        None => Ok(None),
        Some(path) => resolve_picked_app_path(&path).map(Some),
    }
}

/// Core atomic exclusion update shared by the IPC handler and unit tests.
fn apply_app_exclusion(
    state: &AppState,
    window_label: &str,
    raw_exe: &str,
    excluded: bool,
) -> AppResult<Vec<String>> {
    authorize_exclusion_mutation(window_label, excluded)?;
    // Adding requires a validated basename; removing from Settings also deletes legacy entries.
    let target = if excluded {
        normalize_exe_name(raw_exe)?
    } else {
        raw_exe.to_string()
    };
    let storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    let mut conn = state.pool.get()?;
    let updated = settings::update_excluded_app(&mut conn, &target, excluded)?;
    let rules = settings::app_rules(&conn)?;
    drop(conn);
    state.set_excluded_apps(updated.clone());
    state.set_app_rules(rules);
    drop(storage);
    Ok(updated)
}

fn apply_app_rule_upsert(
    state: &AppState,
    window_label: &str,
    raw_exe: &str,
    exclude: bool,
    auto_tag_ids: &[i64],
) -> AppResult<Vec<settings::AppRule>> {
    authorize_settings_only(window_label)?;
    let target = normalize_exe_name(raw_exe)?;
    let storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    let mut conn = state.pool.get()?;
    let (rules, excluded) = settings::upsert_app_rule(&mut conn, &target, exclude, auto_tag_ids)?;
    drop(conn);
    state.set_excluded_apps(excluded);
    state.set_app_rules(rules.clone());
    drop(storage);
    Ok(rules)
}

fn apply_app_rule_remove(
    state: &AppState,
    window_label: &str,
    raw_exe: &str,
) -> AppResult<Vec<settings::AppRule>> {
    authorize_settings_only(window_label)?;
    let storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    let mut conn = state.pool.get()?;
    let (rules, excluded) = settings::remove_app_rule(&mut conn, raw_exe)?;
    drop(conn);
    state.set_excluded_apps(excluded);
    state.set_app_rules(rules.clone());
    drop(storage);
    Ok(rules)
}

/// Lists running visible desktop apps and recently recorded clipboard apps (settings window only).
#[tauri::command]
pub async fn list_exclusion_candidates(
    app: AppHandle,
    window: WebviewWindow,
) -> AppResult<ExclusionCandidates> {
    authorize_settings_only(window.label())?;
    let app_bg = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let self_exe = current_process_exe_name();
        let running = enumerate_running_candidates(self_exe.as_deref());
        let state = app_bg.state::<AppState>();
        let conn = state.pool.get()?;
        let recent =
            build_recent_candidates(&conn, &running, self_exe.as_deref(), MAX_RECENT_CANDIDATES)?;
        Ok(ExclusionCandidates { running, recent })
    })
    .await
    .map_err(|e| AppError::Other(format!("exclusion candidates task failed: {e}")))?
}

/// Opens a native file dialog for a local `.exe` or `.lnk` and returns only the sanitized
/// executable filename, or `null` if cancelled (settings window only).
#[tauri::command]
pub async fn pick_excluded_app(app: AppHandle, window: WebviewWindow) -> AppResult<Option<String>> {
    use tauri_plugin_dialog::DialogExt;

    authorize_settings_only(window.label())?;
    let dialog = app
        .dialog()
        .file()
        .set_title(t("dlg.pickExcludedApp"))
        .add_filter(t("dlg.appFilter"), &["exe", "lnk"])
        .set_parent(&window);

    // Never hold any DB or storage lock while the file dialog is open, and never block the UI loop.
    let (tx, mut rx) = tauri::async_runtime::channel(1);
    dialog.pick_file(move |picked| {
        let _ = tx.try_send(picked);
    });
    let Some(file_path) = rx.recv().await.flatten() else {
        return Ok(None);
    };
    let path = file_path
        .into_path()
        .map_err(|_| AppError::Other(t("err.invalidExcludedApp")))?;

    tauri::async_runtime::spawn_blocking(move || resolve_picked_option(Some(path)))
        .await
        .map_err(|e| AppError::Other(format!("excluded app inspection failed: {e}")))?
}

/// Atomically adds or removes one excluded app, syncs runtime capture policy, and broadcasts
/// `settings://changed`. Settings may add/remove; flyout may only add.
#[tauri::command]
pub async fn set_app_exclusion(
    app: AppHandle,
    window: WebviewWindow,
    exe: String,
    excluded: bool,
) -> AppResult<Vec<String>> {
    let label = window.label().to_string();
    authorize_exclusion_mutation(&label, excluded)?;
    let app_bg = app.clone();
    let updated = tauri::async_runtime::spawn_blocking(move || {
        let state = app_bg.state::<AppState>();
        apply_app_exclusion(&state, &label, &exe, excluded)
    })
    .await
    .map_err(|e| AppError::Other(format!("app exclusion update failed: {e}")))??;
    crate::commands::broadcast_settings(&app);
    Ok(updated)
}

/// Atomically adds or updates a per-app rule (exclude ON/OFF + auto-tag IDs), syncs runtime
/// capture policy & auto-tag cache, and broadcasts `settings://changed` (settings window only).
#[tauri::command]
pub async fn upsert_app_rule(
    app: AppHandle,
    window: WebviewWindow,
    exe: String,
    exclude: bool,
    auto_tag_ids: Vec<i64>,
) -> AppResult<Vec<settings::AppRule>> {
    let label = window.label().to_string();
    authorize_settings_only(&label)?;
    let app_bg = app.clone();
    let rules = tauri::async_runtime::spawn_blocking(move || {
        let state = app_bg.state::<AppState>();
        apply_app_rule_upsert(&state, &label, &exe, exclude, &auto_tag_ids)
    })
    .await
    .map_err(|e| AppError::Other(format!("app rule update failed: {e}")))??;
    crate::commands::broadcast_settings(&app);
    Ok(rules)
}

/// Atomically removes a per-app rule, syncs runtime policy, and broadcasts `settings://changed`
/// (settings window only).
#[tauri::command]
pub async fn remove_app_rule(
    app: AppHandle,
    window: WebviewWindow,
    exe: String,
) -> AppResult<Vec<settings::AppRule>> {
    let label = window.label().to_string();
    authorize_settings_only(&label)?;
    let app_bg = app.clone();
    let rules = tauri::async_runtime::spawn_blocking(move || {
        let state = app_bg.state::<AppState>();
        apply_app_rule_remove(&state, &label, &exe)
    })
    .await
    .map_err(|e| AppError::Other(format!("app rule removal failed: {e}")))??;
    crate::commands::broadcast_settings(&app);
    Ok(rules)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::clipboard::source::SourceApp;
    use crate::db::clips::{self, NewClip};
    use crate::db::migrations;
    use crate::paths::AppPaths;

    fn test_state() -> (tempfile::TempDir, AppState) {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().join("profile"));
        paths.ensure().unwrap();
        let pool = crate::db::open(&paths.db).unwrap();
        (dir, AppState::new(pool, paths))
    }

    fn create_test_shortcut(lnk_path: &Path, target: &str, args: Option<&str>) {
        use windows::Win32::System::Com::{
            CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
            CoUninitialize, IPersistFile,
        };
        use windows::Win32::UI::Shell::{IShellLinkW, ShellLink};
        use windows::core::{HSTRING, Interface};

        let lnk = lnk_path.to_path_buf();
        let target = target.to_string();
        let args = args.map(str::to_string);
        std::thread::spawn(move || {
            struct Guard(bool);
            impl Drop for Guard {
                fn drop(&mut self) {
                    if self.0 {
                        unsafe { CoUninitialize() };
                    }
                }
            }
            let _g = Guard(unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok());
            let link: IShellLinkW =
                unsafe { CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER) }.unwrap();
            if !target.is_empty() {
                unsafe { link.SetPath(&HSTRING::from(target.as_str())) }.unwrap();
            }
            if let Some(a) = &args {
                unsafe { link.SetArguments(&HSTRING::from(a.as_str())) }.unwrap();
            }
            let persist: IPersistFile = link.cast().unwrap();
            unsafe { persist.Save(&HSTRING::from(lnk.as_os_str()), true) }.unwrap();
        })
        .join()
        .unwrap();
    }

    fn visible_window(pid: u32, class_name: &str) -> ObservedWindow {
        ObservedWindow {
            pid,
            visible: true,
            cloaked: false,
            tool_window: false,
            no_activate: false,
            app_window: false,
            has_owner: false,
            iconic: false,
            empty_rect: false,
            class_name: class_name.to_string(),
            child_windows: Vec::new(),
        }
    }

    #[test]
    fn json_contract_uses_camel_case_and_minimal_fields() {
        let payload = ExclusionCandidates {
            running: vec![ExclusionCandidate {
                exe: "Code.exe".into(),
                name: "Visual Studio Code".into(),
            }],
            recent: vec![ExclusionCandidate {
                exe: "한글앱.exe".into(),
                name: "한글앱".into(),
            }],
        };
        let value = serde_json::to_value(&payload).unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "running": [{ "exe": "Code.exe", "name": "Visual Studio Code" }],
                "recent": [{ "exe": "한글앱.exe", "name": "한글앱" }]
            })
        );
        // Ensure no private metadata keys leak into the JSON contract.
        let top = value.as_object().unwrap();
        assert_eq!(top.len(), 2);
        for key in ["running", "recent"] {
            for item in top[key].as_array().unwrap() {
                let obj = item.as_object().unwrap();
                assert_eq!(obj.len(), 2);
                assert!(obj.contains_key("exe") && obj.contains_key("name"));
            }
        }
    }

    #[test]
    fn window_authorization_enforces_narrow_permissions() {
        assert!(authorize_settings_only(crate::panels::SETTINGS).is_ok());
        for denied in [
            crate::flyout::LABEL,
            crate::panels::LIBRARY,
            crate::panels::WELCOME,
            "note-1",
            "notepanel-1",
            "",
        ] {
            assert!(
                authorize_settings_only(denied).is_err(),
                "list/pick must deny {denied}"
            );
        }

        assert!(authorize_exclusion_mutation(crate::panels::SETTINGS, true).is_ok());
        assert!(authorize_exclusion_mutation(crate::panels::SETTINGS, false).is_ok());
        assert!(authorize_exclusion_mutation(crate::flyout::LABEL, true).is_ok());
        assert!(
            authorize_exclusion_mutation(crate::flyout::LABEL, false).is_err(),
            "flyout cannot remove exclusions"
        );
        for denied in [
            crate::panels::LIBRARY,
            crate::panels::WELCOME,
            "note-1",
            "notepanel-1",
            "other",
        ] {
            assert!(
                authorize_exclusion_mutation(denied, true).is_err(),
                "add denied for {denied}"
            );
            assert!(
                authorize_exclusion_mutation(denied, false).is_err(),
                "remove denied for {denied}"
            );
        }
    }

    #[test]
    fn normalize_exe_name_accepts_valid_names_and_rejects_injections() {
        assert_eq!(normalize_exe_name("notepad.exe").unwrap(), "notepad.exe");
        assert_eq!(
            normalize_exe_name("  KeePassXC.EXE  ").unwrap(),
            "KeePassXC.exe"
        );
        assert_eq!(normalize_exe_name("한글앱.EXE").unwrap(), "한글앱.exe");
        assert_eq!(
            normalize_exe_name("내 프로그램 (x64).exe").unwrap(),
            "내 프로그램 (x64).exe"
        );
        assert_eq!(
            normalize_exe_name("app.v2_beta-1.exe").unwrap(),
            "app.v2_beta-1.exe"
        );
        assert_eq!(
            normalize_exe_name("AT&T Connect.exe").unwrap(),
            "AT&T Connect.exe"
        );
        assert_eq!(
            normalize_exe_name("Tom's Notes (x64).EXE").unwrap(),
            "Tom's Notes (x64).exe"
        );
        assert_eq!(
            normalize_exe_name("My App - Beta.exe").unwrap(),
            "My App - Beta.exe"
        );
        assert_eq!(
            normalize_exe_name("한글 앱 & 도구 - Tom's (x64).EXE").unwrap(),
            "한글 앱 & 도구 - Tom's (x64).exe"
        );
        assert_eq!(normalize_exe_name("ÜApp.EXE").unwrap(), "ÜApp.exe");

        assert!(same_exe_name("  ÜApp.EXE  ", "üapp.exe"));
        assert!(same_exe_name("KeePass.exe", " KEEPASS.EXE "));
        assert_eq!(exe_key("  ÜApp.EXE  "), exe_key("üapp.exe"));
        assert!(!same_exe_name("", ""));
        assert!(!same_exe_name("   ", "a.exe"));

        for bad in [
            "",
            "   ",
            ".exe",
            " .exe",
            "..exe",
            ".hidden.exe",
            "app..exe",
            "app .exe",
            "notepad",
            "script.bat",
            "shortcut.lnk",
            "doc.txt",
            "app.exe.txt",
            r"C:\Windows\notepad.exe",
            "C:/Windows/notepad.exe",
            r"dir\app.exe",
            "dir/app.exe",
            r"..\app.exe",
            r".\app.exe",
            r"\\server\share\app.exe",
            "app.exe --silent",
            "app.exe /c calc",
            "app.exe -v",
            "app.exe --arg other.exe",
            "app.exe other.exe",
            "foo --bar.exe",
            "foo -x bar.exe",
            "\"app.exe\"",
            "app.exe\0evil",
            "app.exe\r\n",
            "app:stream.exe",
            "app*.exe",
            "app?.exe",
            "CON.exe",
            "nul.EXE",
            "COM1.exe",
            &format!("{}.exe", "a".repeat(260)),
        ] {
            assert!(normalize_exe_name(bad).is_err(), "should reject {bad:?}");
        }
    }

    #[test]
    fn running_candidates_filter_system_self_duplicates_and_unknown_without_touching_os() {
        let windows = vec![
            // Visible normal app (two windows, same PID -> resolved once)
            visible_window(100, "Chrome_WidgetWin_1"),
            visible_window(100, "Chrome_WidgetWin_1"),
            // Same exe in another PID with different casing -> deduplicated, description queried once
            visible_window(101, "Chrome_WidgetWin_1"),
            // Hidden / cloaked / tool / owned / zero-rect / system class -> filtered out
            ObservedWindow {
                visible: false,
                ..visible_window(200, "App")
            },
            ObservedWindow {
                cloaked: true,
                ..visible_window(201, "App")
            },
            ObservedWindow {
                tool_window: true,
                ..visible_window(202, "App")
            },
            ObservedWindow {
                no_activate: true,
                ..visible_window(203, "App")
            },
            ObservedWindow {
                has_owner: true,
                ..visible_window(204, "App")
            },
            ObservedWindow {
                empty_rect: true,
                ..visible_window(205, "App")
            },
            visible_window(206, "Shell_TrayWnd"),
            visible_window(207, "Progman"),
            // Self PID and self exe -> excluded
            visible_window(999, "TauriWindow"),
            visible_window(300, "TauriWindow"),
            // System host exe -> excluded
            visible_window(301, "ApplicationFrameWindow"),
            // Unknown / unreadable process -> excluded
            visible_window(302, "UnknownApp"),
            // Minimized normal app (iconic + empty rect) -> included, Korean name, stem fallback
            ObservedWindow {
                iconic: true,
                empty_rect: true,
                ..visible_window(400, "KoreanAppClass")
            },
            // App window overriding tool_window -> included with sanitized FileDescription
            ObservedWindow {
                tool_window: true,
                app_window: true,
                ..visible_window(401, "EditorClass")
            },
        ];

        let mut process_lookups: HashMap<u32, usize> = HashMap::new();
        let mut desc_lookups: Vec<PathBuf> = Vec::new();
        let candidates = collect_running_candidates_with(
            windows,
            999,
            Some("PebbleNote.exe"),
            |pid| {
                *process_lookups.entry(pid).or_default() += 1;
                match pid {
                    100 => Some((
                        "chrome.exe".into(),
                        Some(PathBuf::from(r"C:\Synthetic\chrome.exe")),
                    )),
                    101 => Some((
                        "CHROME.EXE".into(),
                        Some(PathBuf::from(r"C:\Synthetic\CHROME.EXE")),
                    )),
                    300 => Some((
                        "pebblenote.exe".into(),
                        Some(PathBuf::from(r"C:\Synthetic\pebblenote.exe")),
                    )),
                    301 => Some((
                        "ApplicationFrameHost.exe".into(),
                        Some(PathBuf::from(
                            r"C:\Windows\System32\ApplicationFrameHost.exe",
                        )),
                    )),
                    302 => None,
                    400 => Some((
                        "한글메모.EXE".into(),
                        Some(PathBuf::from(r"C:\Synthetic\한글메모.EXE")),
                    )),
                    401 => Some((
                        "editor.exe".into(),
                        Some(PathBuf::from(r"C:\Synthetic\editor.exe")),
                    )),
                    _ => Some(("should_not_query.exe".into(), None)),
                }
            },
            |path| {
                desc_lookups.push(path.to_path_buf());
                match path.file_name().and_then(|n| n.to_str()) {
                    Some("chrome.exe") => Some("Google Chrome".into()),
                    Some("editor.exe") => Some("  My\tEditor\r\nPro  ".into()),
                    _ => None,
                }
            },
        );

        // Filtered windows never triggered process lookup; PID 100 was looked up exactly once.
        assert_eq!(process_lookups.get(&100), Some(&1));
        assert!(!process_lookups.contains_key(&200));
        assert!(!process_lookups.contains_key(&206));
        assert!(!process_lookups.contains_key(&999));
        // Duplicate exe (PID 101) did not trigger a second description lookup.
        assert_eq!(desc_lookups.len(), 3);
        assert_eq!(
            candidates,
            vec![
                ExclusionCandidate {
                    exe: "chrome.exe".into(),
                    name: "Google Chrome".into()
                },
                ExclusionCandidate {
                    exe: "editor.exe".into(),
                    name: "My Editor Pro".into()
                },
                ExclusionCandidate {
                    exe: "한글메모.exe".into(),
                    name: "한글메모".into()
                },
            ]
        );
    }

    #[test]
    fn running_candidates_resolve_unique_uwp_child_processes_and_skip_ambiguous_hosts() {
        use crate::clipboard::source::{
            ChildWindowInfo, UWP_CORE_WINDOW_CLASS, UWP_FRAME_CLASS, UWP_HOST_EXE,
        };

        let child = |pid: u32, class_name: &str| ChildWindowInfo {
            pid,
            class_name: class_name.to_string(),
        };
        let uwp_frame = |children: Vec<ChildWindowInfo>| ObservedWindow {
            child_windows: children,
            ..visible_window(301, UWP_FRAME_CLASS)
        };

        let windows = vec![
            // Two distinct UWP apps hosted under the same ApplicationFrameHost.exe PID (301).
            uwp_frame(vec![
                child(301, "ApplicationFrameInputSinkWindow"),
                child(501, UWP_CORE_WINDOW_CLASS),
            ]),
            uwp_frame(vec![
                child(502, UWP_CORE_WINDOW_CLASS),
                child(777, "Chrome_WidgetWin_1"),
            ]),
            // Duplicate second window of the same UWP app -> deduplicated.
            uwp_frame(vec![child(501, UWP_CORE_WINDOW_CLASS)]),
            // Ambiguous: zero CoreWindow children -> skipped.
            uwp_frame(vec![child(301, "ApplicationFrameInputSinkWindow")]),
            // Ambiguous: two distinct CoreWindow child PIDs -> skipped without guessing.
            uwp_frame(vec![
                child(503, UWP_CORE_WINDOW_CLASS),
                child(504, UWP_CORE_WINDOW_CLASS),
            ]),
            // System UWP host child -> skipped by SYSTEM_EXES.
            uwp_frame(vec![child(505, UWP_CORE_WINDOW_CLASS)]),
            // Cloaked suspended UWP frame -> filtered before child lookup.
            ObservedWindow {
                cloaked: true,
                ..uwp_frame(vec![child(506, UWP_CORE_WINDOW_CLASS)])
            },
            // Standalone top-level CoreWindow remains excluded by SYSTEM_WINDOW_CLASSES.
            visible_window(507, UWP_CORE_WINDOW_CLASS),
            // Unicode case-duplicate regular apps -> deduplicated once.
            visible_window(601, "RegularClass"),
            visible_window(602, "RegularClass"),
        ];

        let mut lookups: HashMap<u32, usize> = HashMap::new();
        let candidates = collect_running_candidates_with(
            windows,
            999,
            Some("PebbleNote.exe"),
            |pid| {
                *lookups.entry(pid).or_default() += 1;
                match pid {
                    301 => Some((
                        UWP_HOST_EXE.into(),
                        Some(PathBuf::from(
                            r"C:\Windows\System32\ApplicationFrameHost.exe",
                        )),
                    )),
                    501 => Some((
                        "CalculatorApp.exe".into(),
                        Some(PathBuf::from(r"C:\Synthetic\CalculatorApp.exe")),
                    )),
                    502 => Some((
                        "EnpassUwp.exe".into(),
                        Some(PathBuf::from(r"C:\Synthetic\EnpassUwp.exe")),
                    )),
                    505 => Some((
                        "SearchHost.exe".into(),
                        Some(PathBuf::from(r"C:\Windows\SearchHost.exe")),
                    )),
                    601 => Some((
                        "ÜApp.exe".into(),
                        Some(PathBuf::from(r"C:\Synthetic\ÜApp.exe")),
                    )),
                    602 => Some((
                        "üapp.EXE".into(),
                        Some(PathBuf::from(r"C:\Synthetic\üapp.EXE")),
                    )),
                    _ => Some(("ShouldNotQuery.exe".into(), None)),
                }
            },
            |path| match path.file_name().and_then(|n| n.to_str()) {
                Some("CalculatorApp.exe") => Some("Calculator".into()),
                Some("EnpassUwp.exe") => Some("Enpass".into()),
                _ => None,
            },
        );

        // Shared ApplicationFrameHost PID (301) is looked up once; ambiguous/cloaked/top-level CoreWindow never queried.
        assert_eq!(lookups.get(&301), Some(&1));
        assert!(!lookups.contains_key(&503));
        assert!(!lookups.contains_key(&504));
        assert!(!lookups.contains_key(&506));
        assert!(!lookups.contains_key(&507));
        assert_eq!(
            candidates,
            vec![
                ExclusionCandidate {
                    exe: "CalculatorApp.exe".into(),
                    name: "Calculator".into()
                },
                ExclusionCandidate {
                    exe: "EnpassUwp.exe".into(),
                    name: "Enpass".into()
                },
                ExclusionCandidate {
                    exe: "ÜApp.exe".into(),
                    name: "ÜApp".into()
                },
            ]
        );
    }

    #[test]
    fn recent_candidates_read_source_exe_in_recent_order_dedupe_case_and_never_modify_db() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrations::run(&mut conn).unwrap();

        let insert = |hash: &str, exe: Option<&str>, at: i64| {
            clips::upsert(
                &conn,
                &NewClip {
                    text: Some(hash),
                    hash,
                    source_exe: exe,
                    source_title: Some("Private Document Title - Secret"),
                    at,
                    ..Default::default()
                },
            )
            .unwrap()
        };

        let first = insert("c1", Some("Alpha.exe"), 10);
        insert("c2", Some("beta.exe"), 20);
        insert("c3", None, 25);
        insert("c4", Some(""), 26);
        insert("c5", Some(r"C:\bad\path.exe"), 27);
        insert("c6", Some("PebbleNote.exe"), 28);
        insert("c7", Some("BETA.EXE"), 30);
        insert("c8", Some("한글앱.EXE"), 40);
        // Pasting an older clip updates last_used_at for retention, never visible history order.
        clips::mark_used(&conn, first.id, 90).unwrap();
        assert_eq!(first.id, 1);

        let before_count = clips::count(&conn).unwrap();
        let running = vec![ExclusionCandidate {
            exe: "beta.exe".into(),
            name: "Beta Studio".into(),
        }];
        let recent = build_recent_candidates(&conn, &running, Some("PebbleNote.exe"), 20).unwrap();

        assert_eq!(
            recent,
            vec![
                ExclusionCandidate {
                    exe: "한글앱.exe".into(),
                    name: "한글앱".into()
                },
                // Latest casing (`BETA.EXE` -> `BETA.exe`) kept, display name enriched from running.
                ExclusionCandidate {
                    exe: "BETA.exe".into(),
                    name: "Beta Studio".into()
                },
                ExclusionCandidate {
                    exe: "Alpha.exe".into(),
                    name: "Alpha".into()
                },
            ]
        );
        // Limit is respected and clip rows are untouched.
        let limited = build_recent_candidates(&conn, &running, Some("PebbleNote.exe"), 2).unwrap();
        assert_eq!(limited.len(), 2);
        assert_eq!(clips::count(&conn).unwrap(), before_count);
    }

    #[test]
    fn picked_app_handles_cancel_exe_shortcuts_korean_and_invalid_inputs() {
        let dir = tempfile::tempdir().unwrap();
        let korean_dir = dir.path().join("한글 폴더 테스트");
        std::fs::create_dir_all(&korean_dir).unwrap();

        let dummy_exe = korean_dir.join("샘플앱.EXE");
        std::fs::write(&dummy_exe, b"synthetic dummy exe").unwrap();
        let dummy_txt = korean_dir.join("readme.txt");
        std::fs::write(&dummy_txt, b"not an executable").unwrap();
        let dummy_bat = korean_dir.join("script.bat");
        std::fs::write(&dummy_bat, b"@echo off\r\n").unwrap();
        let fake_exe_dir = korean_dir.join("folder.exe");
        std::fs::create_dir_all(&fake_exe_dir).unwrap();

        // Dummy file without PE version info, missing paths, and UNC paths safely fall back (None).
        assert_eq!(local_file_description(&dummy_exe), None);
        assert_eq!(
            local_file_description(&korean_dir.join("missing.exe")),
            None
        );
        assert_eq!(
            local_file_description(Path::new(r"\\server\share\app.exe")),
            None
        );

        // Cancel -> Ok(None)
        assert_eq!(resolve_picked_option(None).unwrap(), None);

        // Direct local .exe -> normalized basename.exe only (no full path)
        assert_eq!(
            resolve_picked_option(Some(dummy_exe.clone())).unwrap(),
            Some("샘플앱.exe".into())
        );

        // Valid .lnk pointing to local dummy .exe with arguments -> arguments ignored, basename.exe only
        let valid_lnk = korean_dir.join("한글 바로가기.lnk");
        create_test_shortcut(
            &valid_lnk,
            dummy_exe.to_str().unwrap(),
            Some("--secret-arg other.exe"),
        );
        assert_eq!(
            resolve_picked_option(Some(valid_lnk)).unwrap(),
            Some("샘플앱.exe".into())
        );

        // .lnk pointing to non-exe (.txt, .bat) -> rejected
        let txt_lnk = korean_dir.join("text.lnk");
        create_test_shortcut(&txt_lnk, dummy_txt.to_str().unwrap(), None);
        assert!(resolve_picked_app_path(&txt_lnk).is_err());

        let bat_lnk = korean_dir.join("batch.lnk");
        create_test_shortcut(&bat_lnk, dummy_bat.to_str().unwrap(), None);
        assert!(resolve_picked_app_path(&bat_lnk).is_err());

        // .lnk pointing to a folder (even one named *.exe) -> rejected
        let dir_lnk = korean_dir.join("folder.lnk");
        create_test_shortcut(&dir_lnk, fake_exe_dir.to_str().unwrap(), None);
        assert!(resolve_picked_app_path(&dir_lnk).is_err());

        // .lnk pointing to missing target -> rejected
        let missing_lnk = korean_dir.join("missing.lnk");
        let missing_target = korean_dir.join("deleted_app.exe");
        std::fs::write(&missing_target, b"temp").unwrap();
        create_test_shortcut(&missing_lnk, missing_target.to_str().unwrap(), None);
        std::fs::remove_file(&missing_target).unwrap();
        assert!(resolve_picked_app_path(&missing_lnk).is_err());

        // .lnk with empty target -> rejected
        let empty_lnk = korean_dir.join("empty.lnk");
        create_test_shortcut(&empty_lnk, "", None);
        assert!(resolve_picked_app_path(&empty_lnk).is_err());

        // Corrupted / fake .lnk -> rejected
        let corrupt_lnk = korean_dir.join("corrupt.lnk");
        std::fs::write(&corrupt_lnk, b"not a valid shell link").unwrap();
        assert!(resolve_picked_app_path(&corrupt_lnk).is_err());

        // .lnk pointing to another .lnk file (corrupt.lnk has .lnk extension) -> rejected
        let chained_lnk = korean_dir.join("chained.lnk");
        create_test_shortcut(&chained_lnk, corrupt_lnk.to_str().unwrap(), None);
        assert!(resolve_picked_app_path(&chained_lnk).is_err());

        // Direct non-exe (.txt, .bat), folder, missing, relative, UNC -> rejected
        assert!(resolve_picked_app_path(&dummy_txt).is_err());
        assert!(resolve_picked_app_path(&dummy_bat).is_err());
        assert!(resolve_picked_app_path(&fake_exe_dir).is_err());
        assert!(resolve_picked_app_path(&korean_dir.join("nope.exe")).is_err());
        assert!(resolve_picked_app_path(Path::new("relative.exe")).is_err());
        assert!(resolve_picked_app_path(Path::new(r"\\server\share\app.exe")).is_err());
        assert!(resolve_picked_app_path(Path::new(r"\\?\UNC\server\share\app.exe")).is_err());
        assert!(resolve_picked_app_path(Path::new(r"\\.\C:\dir\app.exe")).is_err());

        // Verbatim local disk paths (`\\?\C:\...`), including >260 chars and valid special chars, are accepted.
        let verbatim_dummy = std::fs::canonicalize(&dummy_exe).unwrap();
        assert!(verbatim_dummy.to_str().unwrap().starts_with(r"\\?\"));
        assert_eq!(
            resolve_picked_option(Some(verbatim_dummy)).unwrap(),
            Some("샘플앱.exe".into())
        );

        let verbatim_root = std::fs::canonicalize(dir.path()).unwrap();
        let deep_top = verbatim_root.join("deep_seg_00_abcdefghijklmnopqrstuvwxyz");
        let mut deep_dir = deep_top.clone();
        for i in 1..8 {
            deep_dir = deep_dir.join(format!("deep_seg_{i:02}_abcdefghijklmnopqrstuvwxyz"));
        }
        std::fs::create_dir_all(&deep_dir).unwrap();
        let deep_exe = deep_dir.join("한글 앱 & 도구 - Tom's (x64).EXE");
        assert!(deep_exe.to_str().unwrap().len() > 260);
        std::fs::write(&deep_exe, b"synthetic deep exe").unwrap();
        assert_eq!(
            resolve_picked_app_path(&deep_exe).unwrap(),
            "한글 앱 & 도구 - Tom's (x64).exe"
        );
        assert!(validate_local_path_text(deep_exe.to_str().unwrap()).is_ok());
        let _ = std::fs::remove_dir_all(&deep_top);

        // 8.3 short-name target in .lnk (and direct pick) resolves to the long executable name.
        let long_target = dir.path().join("VeryLongShortcutTargetName.exe");
        std::fs::write(&long_target, b"synthetic long target").unwrap();
        let short_alias = dir.path().join("VERYLO~1.EXE");
        if short_alias.is_file() {
            let short_lnk = dir.path().join("short-target.lnk");
            create_test_shortcut(
                &short_lnk,
                short_alias.to_str().unwrap(),
                Some("--ignored-arg"),
            );
            assert_eq!(
                resolve_picked_app_path(&short_lnk).unwrap(),
                "VeryLongShortcutTargetName.exe"
            );
            assert_eq!(
                resolve_picked_app_path(&short_alias).unwrap(),
                "VeryLongShortcutTargetName.exe"
            );
        }

        assert!(validate_local_path_text(r"\\?\C:\dir\app.exe").is_ok());
        assert!(validate_local_path_text(r"\\server\share\app.exe").is_err());
        assert!(validate_local_path_text(r"//server/share/app.exe").is_err());
        assert!(validate_local_path_text(r"\\?\UNC\server\share\app.exe").is_err());
        assert!(validate_local_path_text(r"\\.\C:\dir\app.exe").is_err());
        assert!(validate_local_path_text(r"\\?\Volume{1234}\app.exe").is_err());
        assert!(validate_local_path_text(r"\\?\C:\dir\..\app.exe").is_err());
        assert!(validate_local_path_text(r"\\?\C:\dir\.\app.exe").is_err());
        assert!(validate_local_path_text(r"\\?\C:/dir/app.exe").is_err());
        assert!(validate_local_path_text(r"\\?\C:\dir\app?.exe").is_err());
        assert!(validate_local_path_text(r"C:\dir\app:stream.exe").is_err());
        assert!(validate_local_path_text(r"C:\dir\..\app.exe").is_err());
        assert!(validate_local_path_text(r"C:relative.exe").is_err());
        assert!(validate_local_path_text("C:\\dir\\app.exe\0tail").is_err());
    }

    #[test]
    fn exclusion_updates_preserve_defaults_user_entries_existing_clips_and_sync_policy() {
        let (_dir, state) = test_state();
        {
            let conn = state.pool.get().unwrap();
            clips::upsert(
                &conn,
                &NewClip {
                    text: Some("existing clip from sample"),
                    hash: "existing-1",
                    source_exe: Some("Sample.exe"),
                    at: 100,
                    ..Default::default()
                },
            )
            .unwrap();
        }

        // First addition preserves all default protected apps.
        let after_add =
            apply_app_exclusion(&state, crate::flyout::LABEL, "Sample.EXE", true).unwrap();
        assert_eq!(after_add.len(), settings::DEFAULT_EXCLUDED_APPS.len() + 1);
        for def in settings::DEFAULT_EXCLUDED_APPS {
            assert!(
                after_add.iter().any(|a| a == def),
                "default {def} preserved"
            );
        }
        assert_eq!(after_add.last().map(String::as_str), Some("Sample.exe"));

        // Case-insensitive duplicate addition is idempotent.
        let after_dup =
            apply_app_exclusion(&state, crate::panels::SETTINGS, "sample.exe", true).unwrap();
        assert_eq!(after_dup, after_add);

        // Runtime capture policy immediately blocks future copies from Sample.exe.
        let policy = state.capture_policy();
        let src = SourceApp {
            exe: Some("SAMPLE.EXE".into()),
            ..Default::default()
        };
        assert!(src.matches_any(policy.excluded.as_deref().unwrap()));

        // Existing clips from Sample.exe are never deleted or retroactively modified.
        {
            let conn = state.pool.get().unwrap();
            assert_eq!(clips::count(&conn).unwrap(), 1);
            let saved = clips::get(&conn, 1).unwrap().unwrap();
            assert_eq!(saved.source_exe.as_deref(), Some("Sample.exe"));
        }

        // Flyout cannot remove; settings can remove and policy updates immediately.
        assert!(apply_app_exclusion(&state, crate::flyout::LABEL, "sample.exe", false).is_err());
        let after_remove =
            apply_app_exclusion(&state, crate::panels::SETTINGS, "SAMPLE.exe", false).unwrap();
        assert_eq!(after_remove.len(), settings::DEFAULT_EXCLUDED_APPS.len());
        assert!(
            !after_remove
                .iter()
                .any(|a| a.eq_ignore_ascii_case("sample.exe"))
        );
        let policy_after = state.capture_policy();
        assert!(!src.matches_any(policy_after.excluded.as_deref().unwrap()));
    }

    #[test]
    fn concurrent_settings_and_flyout_updates_never_lose_entries() {
        let (_dir, state) = test_state();
        // Seed user-defined custom entries alongside defaults; one will be removed concurrently.
        apply_app_exclusion(&state, crate::panels::SETTINGS, "KeepUser.exe", true).unwrap();
        apply_app_exclusion(&state, crate::panels::SETTINGS, "RemoveMe.exe", true).unwrap();

        let state_ref = &state;
        let targets: Vec<(&str, String)> = (0..12)
            .map(|i| {
                let label = if i % 2 == 0 {
                    crate::panels::SETTINGS
                } else {
                    crate::flyout::LABEL
                };
                (label, format!("ConcurrentApp{i}.exe"))
            })
            .collect();

        std::thread::scope(|scope| {
            scope.spawn(move || {
                apply_app_exclusion(state_ref, crate::panels::SETTINGS, "removeme.exe", false)
                    .unwrap();
            });
            for (label, exe) in &targets {
                scope.spawn(move || {
                    apply_app_exclusion(state_ref, label, exe, true).unwrap();
                });
            }
        });

        let stored = settings::excluded_apps(&state.pool.get().unwrap()).unwrap();
        let expected_len = settings::DEFAULT_EXCLUDED_APPS.len() + 1 + targets.len();
        assert_eq!(stored.len(), expected_len);
        assert!(stored.iter().any(|item| item == "KeepUser.exe"));
        assert!(
            !stored
                .iter()
                .any(|item| item.eq_ignore_ascii_case("RemoveMe.exe"))
        );
        for (_, exe) in &targets {
            assert!(stored.iter().any(|item| item == exe), "missing {exe}");
        }
        let runtime = state.capture_policy().excluded.unwrap();
        assert_eq!(runtime, stored);
    }

    #[test]
    fn failed_db_save_preserves_existing_settings_and_runtime_policy() {
        let (_dir, state) = test_state();
        let initial =
            apply_app_exclusion(&state, crate::panels::SETTINGS, "CustomKeep.exe", true).unwrap();
        {
            let conn = state.pool.get().unwrap();
            conn.execute_batch(
                "CREATE TRIGGER reject_excluded_apps BEFORE UPDATE ON settings
                 WHEN NEW.key = 'excluded_apps'
                 BEGIN SELECT RAISE(ABORT, 'synthetic save failure'); END;",
            )
            .unwrap();
        }

        assert!(apply_app_exclusion(&state, crate::flyout::LABEL, "WillFail.exe", true).is_err());
        assert!(
            apply_app_exclusion(&state, crate::panels::SETTINGS, "CustomKeep.exe", false).is_err()
        );

        let stored = settings::excluded_apps(&state.pool.get().unwrap()).unwrap();
        assert_eq!(stored, initial);
        assert_eq!(state.capture_policy().excluded.unwrap(), initial);
    }

    #[test]
    fn legacy_malformed_entries_can_be_removed_while_new_additions_stay_validated() {
        let (_dir, state) = test_state();
        let legacy = vec![
            "KeePass.exe".to_string(),
            r"C:\Legacy\old.exe".to_string(),
            "notepad".to_string(),
            "CON.exe".to_string(),
            "app.exe --arg".to_string(),
            "  ÜApp.EXE  ".to_string(),
        ];
        {
            let conn = state.pool.get().unwrap();
            settings::set(&conn, settings::EXCLUDED_APPS, &legacy).unwrap();
        }
        state.set_excluded_apps(legacy.clone());

        // New registrations still reject paths, arguments, reserved names, and non-.exe values.
        for bad in [
            r"C:\Legacy\old.exe",
            "notepad",
            "CON.exe",
            "app.exe --arg",
            "unknown",
        ] {
            assert!(apply_app_exclusion(&state, crate::panels::SETTINGS, bad, true).is_err());
            assert!(apply_app_exclusion(&state, crate::flyout::LABEL, bad, true).is_err());
        }

        // Unicode duplicate with whitespace already in list is recognized and not added twice.
        let deduped =
            apply_app_exclusion(&state, crate::panels::SETTINGS, "üapp.exe", true).unwrap();
        assert_eq!(deduped, legacy);

        // Flyout still cannot remove any entry.
        assert!(
            apply_app_exclusion(&state, crate::flyout::LABEL, r"C:\Legacy\old.exe", false).is_err()
        );

        // Settings can delete every legacy malformed entry and Unicode/whitespace entry cleanly.
        for item in [
            r"C:\Legacy\old.exe",
            "notepad",
            "CON.exe",
            "app.exe --arg",
            "üapp.exe",
        ] {
            apply_app_exclusion(&state, crate::panels::SETTINGS, item, false).unwrap();
        }
        let remaining = settings::excluded_apps(&state.pool.get().unwrap()).unwrap();
        assert_eq!(remaining, vec!["KeePass.exe"]);
        assert_eq!(state.capture_policy().excluded.unwrap(), remaining);
    }

    #[test]
    fn app_rule_upsert_and_remove_enforce_auth_validation_db_and_runtime_sync() {
        let (_dir, state) = test_state();

        // Only the settings window may upsert or remove app rules.
        for denied in [crate::flyout::LABEL, crate::panels::LIBRARY, crate::panels::WELCOME, "note-1", ""] {
            assert!(apply_app_rule_upsert(&state, denied, "Code.exe", false, &[1]).is_err());
            assert!(apply_app_rule_remove(&state, denied, "Code.exe").is_err());
        }

        // Invalid executable names are rejected before touching DB or runtime state.
        for bad in ["", "notepad", r"C:\Windows\notepad.exe", "CON.exe", "app.exe --flag"] {
            assert!(apply_app_rule_upsert(&state, crate::panels::SETTINGS, bad, false, &[1]).is_err());
        }

        // Valid auto-tag rule normalizes exe & tag IDs and immediately updates runtime cache without excluding.
        let rules = apply_app_rule_upsert(
            &state,
            crate::panels::SETTINGS,
            "  Code.EXE  ",
            false,
            &[4, 2, 4, 0, -1],
        )
        .unwrap();
        assert_eq!(
            rules.iter().find(|r| r.exe == "Code.exe"),
            Some(&settings::AppRule {
                exe: "Code.exe".into(),
                exclude: false,
                auto_tag_ids: vec![2, 4],
            })
        );
        let code_src = SourceApp { exe: Some("code.exe".into()), ..Default::default() };
        assert_eq!(state.exclusion_skip_reason(&code_src), None);
        assert_eq!(state.auto_tag_ids_for_source(&code_src), vec![2, 4]);

        // Flipping exclude=true blocks capture and suppresses auto-tags in runtime cache while keeping DB synced.
        apply_app_rule_upsert(&state, crate::panels::SETTINGS, "code.exe", true, &[2, 4]).unwrap();
        assert_eq!(state.exclusion_skip_reason(&code_src), Some("excluded_app"));
        assert!(state.auto_tag_ids_for_source(&code_src).is_empty());
        assert!(
            settings::excluded_apps(&state.pool.get().unwrap())
                .unwrap()
                .iter()
                .any(|e| e == "Code.exe")
        );

        // Removing the rule clears both DB settings and runtime caches.
        let after_remove = apply_app_rule_remove(&state, crate::panels::SETTINGS, "CODE.EXE").unwrap();
        assert!(!after_remove.iter().any(|r| r.exe.eq_ignore_ascii_case("code.exe")));
        assert_eq!(state.exclusion_skip_reason(&code_src), None);
        assert!(state.auto_tag_ids_for_source(&code_src).is_empty());
        assert!(
            !settings::excluded_apps(&state.pool.get().unwrap())
                .unwrap()
                .iter()
                .any(|e| e.eq_ignore_ascii_case("code.exe"))
        );

        // Failed DB commit leaves both DB and runtime state unchanged.
        apply_app_rule_upsert(&state, crate::panels::SETTINGS, "Keep.exe", false, &[7]).unwrap();
        {
            let conn = state.pool.get().unwrap();
            conn.execute_batch(
                "CREATE TRIGGER reject_app_rules_sync BEFORE UPDATE ON settings
                 WHEN NEW.key = 'excluded_apps'
                 BEGIN SELECT RAISE(ABORT, 'synthetic app rule failure'); END;",
            )
            .unwrap();
        }
        assert!(apply_app_rule_upsert(&state, crate::panels::SETTINGS, "Keep.exe", true, &[9]).is_err());
        assert!(apply_app_rule_remove(&state, crate::panels::SETTINGS, "Keep.exe").is_err());
        let keep_src = SourceApp { exe: Some("Keep.exe".into()), ..Default::default() };
        assert_eq!(state.exclusion_skip_reason(&keep_src), None);
        assert_eq!(state.auto_tag_ids_for_source(&keep_src), vec![7]);
    }

    #[test]
    fn set_app_exclusion_synchronizes_with_app_rules_and_preserves_auto_tags() {
        let (_dir, state) = test_state();

        // Create an auto-tag rule for Editor.exe and a pure exclusion rule for Secret.exe.
        apply_app_rule_upsert(&state, crate::panels::SETTINGS, "Editor.exe", false, &[5, 8]).unwrap();
        apply_app_rule_upsert(&state, crate::panels::SETTINGS, "Secret.exe", true, &[]).unwrap();

        let editor_src = SourceApp { exe: Some("editor.exe".into()), ..Default::default() };
        let secret_src = SourceApp { exe: Some("secret.exe".into()), ..Default::default() };
        assert_eq!(state.auto_tag_ids_for_source(&editor_src), vec![5, 8]);
        assert_eq!(state.exclusion_skip_reason(&secret_src), Some("excluded_app"));

        // Excluding Editor.exe from flyout flips exclude=true in both DB and runtime while keeping auto_tag_ids.
        apply_app_exclusion(&state, crate::flyout::LABEL, "EDITOR.EXE", true).unwrap();
        assert_eq!(state.exclusion_skip_reason(&editor_src), Some("excluded_app"));
        assert!(state.auto_tag_ids_for_source(&editor_src).is_empty());
        let stored_rules = settings::app_rules(&state.pool.get().unwrap()).unwrap();
        assert_eq!(
            stored_rules.iter().find(|r| r.exe == "Editor.exe"),
            Some(&settings::AppRule {
                exe: "Editor.exe".into(),
                exclude: true,
                auto_tag_ids: vec![5, 8],
            })
        );

        // Un-excluding Editor.exe from Settings restores exclude=false AND immediately restores runtime auto-tags.
        apply_app_exclusion(&state, crate::panels::SETTINGS, "editor.exe", false).unwrap();
        assert_eq!(state.exclusion_skip_reason(&editor_src), None);
        assert_eq!(state.auto_tag_ids_for_source(&editor_src), vec![5, 8]);

        // Un-excluding pure exclusion Secret.exe removes it from both excluded_apps and app_rules.
        apply_app_exclusion(&state, crate::panels::SETTINGS, "SECRET.EXE", false).unwrap();
        assert_eq!(state.exclusion_skip_reason(&secret_src), None);
        assert!(
            !settings::app_rules(&state.pool.get().unwrap())
                .unwrap()
                .iter()
                .any(|r| r.exe.eq_ignore_ascii_case("secret.exe"))
        );
    }
}
