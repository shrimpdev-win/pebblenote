//! Regular (decorated) app windows: memo library and settings.

use std::sync::OnceLock;

use tauri::window::{Effect, EffectsBuilder};
use tauri::{AppHandle, Emitter, Manager, Theme, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

use crate::db::settings;
use crate::error::AppResult;
use crate::state::AppState;

pub const LIBRARY: &str = "library";
pub const SETTINGS: &str = "settings";
pub const WELCOME: &str = "welcome";

// ---- Optional Mica backdrop (PRD §9, opt-in revision of R6) ----

#[link(name = "ntdll", kind = "raw-dylib")]
unsafe extern "system" {
    fn RtlGetVersion(info: *mut windows::Win32::System::SystemInformation::OSVERSIONINFOW) -> i32;
}

/// (major, minor, build). RtlGetVersion is not subject to the manifest-based version lie
/// of GetVersionEx.
pub fn os_version() -> Option<(u32, u32, u32)> {
    let mut info = windows::Win32::System::SystemInformation::OSVERSIONINFOW {
        dwOSVersionInfoSize: std::mem::size_of::<windows::Win32::System::SystemInformation::OSVERSIONINFOW>() as u32,
        ..Default::default()
    };
    let ok = unsafe { RtlGetVersion(&mut info) } == 0;
    ok.then_some((info.dwMajorVersion, info.dwMinorVersion, info.dwBuildNumber))
}

/// Mica needs Windows 11 (build 22000+).
pub fn mica_supported() -> bool {
    static SUPPORTED: OnceLock<bool> = OnceLock::new();
    *SUPPORTED.get_or_init(|| os_version().is_some_and(|(major, _, build)| major >= 10 && build >= 22000))
}

#[derive(Default)]
struct Appearance {
    theme: Option<Theme>,
    mica_mode: Option<String>,
}

/// Match the page: Fluent uses the selected mode; other skins have fixed tones.
/// Native title bars follow it even when Mica is unavailable or off.
fn appearance(conn: &r2d2_sqlite::rusqlite::Connection, supports_mica: bool) -> AppResult<Appearance> {
    // Same legacy handling as the settings reader: `theme` once held system/light/dark.
    let design: String = settings::get_or(conn, settings::THEME, "fluent".to_string())?;
    let legacy = settings::MODES.contains(&design.as_str());
    let mode = if legacy { design.clone() } else { settings::get_or(conn, settings::MODE, "system".to_string())? };
    let native_mode = match design.as_str() {
        "paper" | "pop" => "light",
        "neon" | "aurora" => "dark",
        _ => mode.as_str(),
    };
    let theme = match native_mode {
        "light" => Some(Theme::Light),
        "dark" => Some(Theme::Dark),
        _ => None,
    };
    let mica_mode = if supports_mica
        && (legacy || design == "fluent")
        && settings::get_or(conn, settings::WINDOW_MICA, false)?
    {
        Some(mode)
    } else {
        None
    };
    Ok(Appearance { theme, mica_mode })
}

fn apply_effect_to(win: &WebviewWindow, appearance: &Appearance, supports_mica: bool) {
    if let Err(e) = win.set_theme(appearance.theme) {
        log::warn!("window theme {}: {e}", win.label());
    }
    if !supports_mica {
        return;
    }
    let result = match appearance.mica_mode.as_deref() {
        Some(mode) => {
            let effect = match mode {
                "light" => Effect::MicaLight,
                "dark" => Effect::MicaDark,
                _ => Effect::Mica,
            };
            win.set_effects(EffectsBuilder::new().effect(effect).build())
        }
        None => win.set_effects(None),
    };
    if let Err(e) = result {
        log::warn!("window effect {}: {e}", win.label());
    }
}

/// Re-applies native theme and Mica to the open library/settings windows. Sticky notes keep
/// their own colors and the flyout's rounded CSS panel cannot host a rectangular backdrop.
pub fn apply_effects(app: &AppHandle) {
    let supports_mica = mica_supported();
    let appearance = match app.state::<AppState>().pool.get().map_err(Into::into)
        .and_then(|conn| appearance(&conn, supports_mica)) {
        Ok(a) => a,
        Err(e) => {
            log::warn!("window effect: {e}");
            return;
        }
    };
    for label in [LIBRARY, SETTINGS] {
        if let Some(win) = app.get_webview_window(label) {
            apply_effect_to(&win, &appearance, supports_mica);
        }
    }
}

fn open(app: &AppHandle, label: &str, title_key: &str, w: f64, h: f64) -> AppResult<()> {
    open_at(app, label, title_key, w, h, None)
}

/// `section` asks the settings page to show one of its tabs (e.g. "help" from the tray).
fn open_at(app: &AppHandle, label: &str, title_key: &str, w: f64, h: f64, section: Option<&str>) -> AppResult<()> {
    if let Some(win) = app.get_webview_window(label) {
        crate::webview_memory::normal(&win);
        win.unminimize()?;
        win.show()?;
        win.set_focus()?;
        if let Some(section) = section {
            let _ = win.emit("settings://section", section);
        }
        return Ok(());
    }
    let supports_mica = mica_supported();
    let appearance = appearance(&*app.state::<AppState>().pool.get()?, supports_mica)?;
    let win = WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .title(crate::i18n::t(title_key))
        .theme(appearance.theme)
        .inner_size(w, h)
        .min_inner_size(w * 0.7, h * 0.7)
        .center()
        .focused(true)
        // On Windows 11 the window is created transparent so Mica can be toggled live;
        // with Mica off the page paints its own opaque background (--window-bg).
        .transparent(supports_mica)
        .additional_browser_args(crate::webview_memory::BROWSER_ARGS)
        // The page reads the requested tab from local storage on start, like a request
        // from another window (PRD-0.2 C-04).
        .initialization_script(section.map_or_else(String::new, |section| format!(
            "try {{ localStorage.setItem('pn.settings.section', {}); }} catch (e) {{}}",
            serde_json::to_string(section).unwrap_or_else(|_| "\"\"".into())
        )))
        .build()?;
    crate::webview_memory::watch_process_failure(&win);
    crate::tray::apply_window_icon(app, &win);
    crate::webview_memory::attach(&win, true);
    apply_effect_to(&win, &appearance, supports_mica);
    if label == SETTINGS {
        // Closing the window while a shortcut is being recorded may never deliver the
        // frontend's resume call; restore the global shortcuts here (resume is idempotent).
        let app = app.clone();
        win.on_window_event(move |event| {
            if matches!(event, WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed)
                && let Err(e) = crate::shortcuts::resume(&app) {
                    log::warn!("restore shortcuts after settings close: {e}");
                }
        });
    }
    Ok(())
}

/// Window creation is moved off tray/shortcut handlers (wry deadlock on Windows).
fn spawn_open(app: &AppHandle, label: &'static str, title_key: &'static str, w: f64, h: f64) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = open(&app, label, title_key, w, h) {
            log::warn!("open {label}: {e}");
        }
    });
}

pub fn open_library(app: &AppHandle) {
    spawn_open(app, LIBRARY, "title.library", 900.0, 640.0);
}

pub fn open_settings(app: &AppHandle) {
    spawn_open(app, SETTINGS, "title.settings", 780.0, 600.0);
}

/// Opens settings on one tab, e.g. the help tab from the tray menu (PRD-0.2 C-04).
pub fn open_settings_section(app: &AppHandle, section: &'static str) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = open_at(&app, SETTINGS, "title.settings", 780.0, 600.0, Some(section)) {
            log::warn!("open settings {section}: {e}");
        }
    });
}

/// First-run welcome and consent (PRD-0.2 C-01).
pub fn open_welcome(app: &AppHandle) {
    // Wide enough that the default text fits without scrolling in every language; 640 high
    // still fits a 720p work area (1080p at 150%).
    spawn_open(app, WELCOME, "title.welcome", 660.0, 640.0);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_theme_follows_skin_and_mode_independently_of_mica() {
        let mut conn = r2d2_sqlite::rusqlite::Connection::open_in_memory().unwrap();
        crate::db::migrations::run(&mut conn).unwrap();
        for design in ["fluent", "paper", "neon", "aurora", "pop"] {
            settings::set(&conn, settings::THEME, &design).unwrap();
            for supports_mica in [false, true] {
                for mica in [false, true] {
                    settings::set(&conn, settings::WINDOW_MICA, &mica).unwrap();
                    for (mode, fluent_theme) in [("light", Some(Theme::Light)), ("dark", Some(Theme::Dark)), ("system", None)] {
                        settings::set(&conn, settings::MODE, &mode).unwrap();
                        let actual = appearance(&conn, supports_mica).unwrap();
                        let expected = match design {
                            "paper" | "pop" => Some(Theme::Light),
                            "neon" | "aurora" => Some(Theme::Dark),
                            _ => fluent_theme,
                        };
                        assert_eq!(actual.theme, expected);
                        assert_eq!(actual.mica_mode.as_deref(), (supports_mica && mica && design == "fluent").then_some(mode));
                    }
                }
            }
        }
    }

    #[test]
    fn legacy_mode_keeps_native_titlebar_and_mica_in_agreement() {
        let mut conn = r2d2_sqlite::rusqlite::Connection::open_in_memory().unwrap();
        crate::db::migrations::run(&mut conn).unwrap();
        settings::set(&conn, settings::THEME, &"dark").unwrap();
        settings::set(&conn, settings::MODE, &"light").unwrap();
        settings::set(&conn, settings::WINDOW_MICA, &true).unwrap();
        let actual = appearance(&conn, true).unwrap();
        assert_eq!(actual.theme, Some(Theme::Dark));
        assert_eq!(actual.mica_mode.as_deref(), Some("dark"));
        let unsupported = appearance(&conn, false).unwrap();
        assert_eq!(unsupported.theme, Some(Theme::Dark));
        assert!(unsupported.mica_mode.is_none());
    }
}
