use tauri::menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::image::Image;
use tauri::{AppHandle, Emitter, Manager, Wry};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::flyout;
use crate::i18n::t;
use crate::shortcuts::Action;
use crate::state::AppState;

const TRAY_ID: &str = "main";
// Window creation and tray callbacks run on the UI thread. Keep DB access and image
// decoding out of those callbacks; settings writers refresh this small owned image.
static ACTIVE_ICON: std::sync::RwLock<Option<Image<'static>>> = std::sync::RwLock::new(None);
static ICON_REFRESH: std::sync::Mutex<()> = std::sync::Mutex::new(());
static ANIMATOR: OnceLock<Arc<IconAnimator>> = OnceLock::new();

struct IconFrame {
    image: Image<'static>,
    delay: Duration,
}

struct IconSequence {
    frames: Vec<IconFrame>,
    paused: Image<'static>,
}

struct Playback {
    sequence: Arc<IconSequence>,
    generation: u64,
    index: usize,
    paused: bool,
    pending: bool,
    stopped: bool,
    due: Option<Instant>,
}

impl Playback {
    fn new(sequence: Arc<IconSequence>, paused: bool) -> Self {
        Self { sequence, generation: 0, index: 0, paused, pending: false, stopped: false, due: Some(Instant::now()) }
    }

    fn replace(&mut self, sequence: Arc<IconSequence>) {
        self.sequence = sequence;
        self.restart();
    }

    fn restart(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.index = 0;
        self.due = Some(Instant::now());
    }

    fn frame(&self) -> Image<'static> {
        if self.paused { self.sequence.paused.clone() } else { self.sequence.frames[self.index].image.clone() }
    }

    fn accepts(&self, generation: u64) -> bool {
        !self.stopped && self.generation == generation
    }

    fn displayed(&mut self, now: Instant) {
        if !self.paused && self.sequence.frames.len() > 1 {
            let delay = self.sequence.frames[self.index].delay;
            self.index = (self.index + 1) % self.sequence.frames.len();
            self.due = Some(now + delay);
        }
    }
}

struct IconAnimator {
    playback: Mutex<Playback>,
    wake: Condvar,
    worker: Mutex<Option<std::thread::JoinHandle<()>>>,
}

fn start_animation(app: &AppHandle, sequence: Arc<IconSequence>, paused: bool) -> bool {
    let controller = Arc::new(IconAnimator {
        playback: Mutex::new(Playback::new(sequence, paused)),
        wake: Condvar::new(),
        worker: Mutex::new(None),
    });
    if ANIMATOR.set(controller.clone()).is_err() { return false; }
    let state = controller.clone();
    let app = app.clone();
    match std::thread::Builder::new().name("tray-animation".into()).spawn(move || animation_worker(app, state)) {
        Ok(handle) => {
            *controller.worker.lock().unwrap_or_else(|e| e.into_inner()) = Some(handle);
            true
        }
        Err(error) => {
            controller.playback.lock().unwrap_or_else(|e| e.into_inner()).stopped = true;
            log::warn!("tray animation worker: {error}");
            false
        }
    }
}

fn animation_worker(app: AppHandle, controller: Arc<IconAnimator>) {
    loop {
        let mut state = controller.playback.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if state.stopped { return; }
            if !state.pending
                && let Some(due) = state.due {
                    let now = Instant::now();
                    if due <= now { break; }
                    state = controller.wake.wait_timeout(state, due - now).unwrap_or_else(|e| e.into_inner()).0;
                    continue;
                }
            state = controller.wake.wait(state).unwrap_or_else(|e| e.into_inner());
        }
        let generation = state.generation;
        let icon = state.frame();
        state.pending = true;
        state.due = None;
        drop(state);
        let callback_state = controller.clone();
        let callback_app = app.clone();
        // Never hold a worker lock while dispatching to the UI. At most one callback is
        // queued, even if Windows is busy. Validate the generation on the UI thread so
        // a replaced/paused animation can never put an old frame back.
        if app.run_on_main_thread(move || {
            let mut state = callback_state.playback.lock().unwrap_or_else(|e| e.into_inner());
            state.pending = false;
            if state.accepts(generation) {
                // Wry's main-thread dispatcher executes nested tasks inline. No worker
                // waits on the UI while holding this mutex; pause/reset can safely lock it.
                if let Some(tray) = callback_app.tray_by_id(TRAY_ID) {
                    match tray.set_icon(Some(icon)) {
                        Ok(()) => state.displayed(Instant::now()),
                        Err(error) => log::warn!("tray frame update stopped: {error}"),
                    }
                }
            }
            callback_state.wake.notify_one();
        }).is_err() {
            controller.playback.lock().unwrap_or_else(|e| e.into_inner()).stopped = true;
            return;
        }
    }
}

/// Wake and join the single worker only on actual application exit, never window close.
pub fn shutdown_animation() {
    if let Some(controller) = ANIMATOR.get() {
        {
            let mut state = controller.playback.lock().unwrap_or_else(|e| e.into_inner());
            state.stopped = true;
            state.generation = state.generation.wrapping_add(1);
        }
        controller.wake.notify_one();
        if let Some(worker) = controller.worker.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = worker.join();
        }
    }
}

/// Menu handles that need to be read or updated after creation.
pub struct TrayHandles {
    #[cfg(feature = "native-validation")]
    menu: Menu<Wry>,
    pause: CheckMenuItem<Wry>,
    clipboard: MenuItem<Wry>,
    new_note: MenuItem<Wry>,
    toggle_notes: MenuItem<Wry>,
    detach_desk: MenuItem<Wry>,
    library: MenuItem<Wry>,
    settings: MenuItem<Wry>,
    help: MenuItem<Wry>,
    quit: MenuItem<Wry>,
}

pub fn init(app: &AppHandle) -> tauri::Result<()> {
    let sequence = refresh_icon(app);
    let paused = app.state::<AppState>().is_capture_paused();
    let none = None::<&str>;
    #[cfg(not(feature = "native-validation"))]
    let header_title = t("app.name");
    #[cfg(feature = "native-validation")]
    let header_title = format!("PebbleNote Validation [{}]", std::process::id());
    let header = MenuItem::with_id(app, "header", header_title, false, none)?;
    let clipboard = MenuItem::with_id(app, "clipboard", t("tray.clipboard"), true, none)?;
    let new_note = MenuItem::with_id(app, "new_note", t("tray.newNote"), true, none)?;
    let toggle_notes = MenuItem::with_id(app, "toggle_notes", t("tray.toggleNotes"), true, none)?;
    let detach_desk = MenuItem::with_id(app, "detach_desk", t("tray.detachDesk"), true, none)?;
    let library = MenuItem::with_id(app, "library", t("tray.library"), true, none)?;
    let pause = CheckMenuItem::with_id(app, "pause", t("tray.pause"), true, paused, none)?;
    let settings = MenuItem::with_id(app, "settings", t("tray.settings"), true, none)?;
    let help = MenuItem::with_id(app, "help", t("tray.help"), true, none)?;
    let quit = MenuItem::with_id(app, "quit", t("tray.quit"), true, none)?;
    let sep = || PredefinedMenuItem::separator(app);

    let menu = Menu::with_items(
        app,
        &[
            &header, &sep()?,
            &clipboard, &new_note, &toggle_notes, &detach_desk, &library, &sep()?,
            &pause, &settings, &help, &quit,
        ],
    )?;

    app.manage(TrayHandles {
        #[cfg(feature = "native-validation")]
        menu: menu.clone(),
        pause, clipboard, new_note, toggle_notes, detach_desk, library: library.clone(), settings: settings.clone(), help, quit: quit.clone()
    });

    let initial_icon = active_icon(app)
        .map(|icon| if paused { greyed(&icon) } else { icon })
        .expect("bundle icon missing");
    TrayIconBuilder::with_id(TRAY_ID)
        .icon(initial_icon)
        .tooltip(if paused { t("tray.tooltipPaused") } else { t("app.name") })
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(on_menu_event)
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Enter { .. } => flyout::remember_target(tray.app_handle()),
            TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } => {
                flyout::toggle(tray.app_handle());
            }
            _ => {}
        })
        .build(app)?;
    if let Some(sequence) = sequence {
        let _ = start_animation(app, sequence, paused);
    }
    Ok(())
}

fn on_menu_event(app: &AppHandle, event: MenuEvent) {
    #[cfg(feature = "native-validation")]
    crate::validation::record("tray_menu_action", serde_json::json!({"id":event.id().as_ref()}));
    match event.id().as_ref() {
        "clipboard" => flyout::show(app),
        "new_note" => crate::stickies::spawn_new(app),
        "toggle_notes" => crate::stickies::spawn_toggle_all(app),
        "detach_desk" => crate::desk::spawn_detach_all(app),
        "library" => crate::panels::open_library(app),
        "settings" => crate::panels::open_settings(app),
        "help" => crate::panels::open_settings_section(app, "help"),
        "pause" => {
            // CheckMenuItem flips its own state on click; mirror it into app state.
            let paused = app.state::<TrayHandles>().pause.is_checked().unwrap_or(false);
            set_capture_paused(app, paused);
        }
        "quit" => crate::lifecycle::quit(app),
        _ => {}
    }
}

#[cfg(feature = "native-validation")]
pub fn validation_popup(app: &AppHandle, label: &str) -> crate::error::AppResult<()> {
    use tauri::menu::ContextMenu;
    let window = app.get_webview_window(label).ok_or_else(|| crate::error::AppError::Other("validation window missing".into()))?;
    app.state::<TrayHandles>().menu.popup(window.as_ref().window().clone())?;
    Ok(())
}

/// Re-applies menu labels after the UI language changes.
pub fn retranslate(app: &AppHandle) {
    let Some(h) = app.try_state::<TrayHandles>() else { return };
    let _ = h.clipboard.set_text(t("tray.clipboard"));
    let _ = h.new_note.set_text(t("tray.newNote"));
    let _ = h.toggle_notes.set_text(t("tray.toggleNotes"));
    let _ = h.detach_desk.set_text(t("tray.detachDesk"));
    let _ = h.library.set_text(t("tray.library"));
    let _ = h.pause.set_text(t("tray.pause"));
    let _ = h.settings.set_text(t("tray.settings"));
    let _ = h.help.set_text(t("tray.help"));
    let _ = h.quit.set_text(t("tray.quit"));
    let paused = app.state::<AppState>().is_capture_paused();
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some(if paused { t("tray.tooltipPaused") } else { t("app.name") }));
    }
}

/// Shows the current shortcut next to its menu item (updated when the user changes it).
pub fn set_accelerator(app: &AppHandle, action: Action, accelerator: Option<&str>) {
    let Some(handles) = app.try_state::<TrayHandles>() else { return };
    let item = match action {
        Action::Flyout => &handles.clipboard,
        Action::NewNote => &handles.new_note,
        Action::ToggleNotes => &handles.toggle_notes,
    };
    if let Err(e) = item.set_accelerator(accelerator) {
        log::warn!("tray accelerator {action:?}: {e}");
    }
}

/// Active app icon: user-configured custom icon if valid, otherwise the default bundle icon.
pub fn active_icon(app: &AppHandle) -> Option<Image<'static>> {
    ACTIVE_ICON.read().unwrap_or_else(|e| e.into_inner()).clone().or_else(|| default_icon(app))
}

fn default_icon(app: &AppHandle) -> Option<Image<'static>> {
    app.default_window_icon().map(|i| Image::new_owned(i.rgba().to_vec(), i.width(), i.height()))
}

fn load_icon(app: &AppHandle) -> Option<(Image<'static>, Vec<IconFrame>)> {
    if let Some(state) = app.try_state::<AppState>() {
        // Release the connection before any file IO or image decoder admission wait.
        let hash = state.pool.get().ok().and_then(|conn| crate::db::settings::custom_app_icon(&conn).ok().flatten());
        if let Some(hash) = hash {
            let store = crate::blob::BlobStore::new(&state.paths);
            // New uploads always have a bounded thumbnail. Original/GIF/preview are
            // compatibility fallbacks if a derivative is missing.
            for path in [store.thumb(&hash), store.original(&hash), store.gif(&hash), store.preview(&hash)] {
                if let Ok(bytes) = crate::stickies::read_image_bytes(&path)
                    && let Ok(decoded) = crate::imaging::decode(&bytes) {
                        let sq = crate::imaging::square_icon(&decoded, 256);
                        drop(decoded);
                        drop(bytes);
                        let (w, h) = sq.dimensions();
                        let icon = Image::new_owned(sq.into_raw(), w, h);
                        let animation = crate::stickies::read_image_bytes(&store.gif(&hash))
                            .ok()
                            .and_then(|bytes| crate::imaging::decode_icon_animation(&bytes).ok())
                            .filter(|frames| frames.len() > 1)
                            .map(|frames| frames.into_iter().map(|frame| {
                                let (w, h) = frame.pixels.dimensions();
                                IconFrame { image: Image::new_owned(frame.pixels.into_raw(), w, h), delay: frame.delay }
                            }).collect())
                            .unwrap_or_default();
                        return Some((icon, animation));
                    }
            }
        }
    }
    default_icon(app).map(|icon| (icon, Vec::new()))
}

fn refresh_icon(app: &AppHandle) -> Option<Arc<IconSequence>> {
    let loaded = load_icon(app);
    *ACTIVE_ICON.write().unwrap_or_else(|e| e.into_inner()) = loaded.as_ref().map(|(icon, _)| icon.clone());
    loaded.map(|(icon, frames)| {
        let paused = greyed(&icon);
        let frames = if frames.is_empty() { vec![IconFrame { image: icon, delay: Duration::from_millis(100) }] } else { frames };
        Arc::new(IconSequence { frames, paused })
    })
}

pub fn apply_window_icon(app: &AppHandle, win: &tauri::WebviewWindow) {
    if let Some(icon) = active_icon(app) {
        let _ = win.set_icon(icon);
    }
}

pub fn apply_app_icon(app: &AppHandle) {
    // Settings writes are serialized separately; serialize their post-commit UI
    // refreshes too so a slower earlier decode cannot replace a newer icon.
    let _refresh = ICON_REFRESH.lock().unwrap_or_else(|e| e.into_inner());
    let sequence = refresh_icon(app);
    let Some(icon) = active_icon(app) else { return };
    let started = if ANIMATOR.get().is_none() {
        let paused = app.try_state::<AppState>().is_some_and(|s| s.is_capture_paused());
        sequence.as_ref().is_some_and(|seq| start_animation(app, seq.clone(), paused))
    } else {
        false
    };
    let queued = if started {
        true
    } else if let (Some(controller), Some(sequence)) = (ANIMATOR.get(), sequence) {
        let mut state = controller.playback.lock().unwrap_or_else(|e| e.into_inner());
        if state.stopped { false } else {
            // Pause changes update AppState before taking this same mutex. Read here so
            // a slow icon decode cannot overwrite a newer pause with an earlier snapshot.
            state.paused = app.try_state::<AppState>().is_some_and(|s| s.is_capture_paused());
            state.replace(sequence);
            controller.wake.notify_one();
            true
        }
    } else { false };
    if !queued {
        let paused = app.try_state::<AppState>().is_some_and(|s| s.is_capture_paused());
        if let Some(tray) = app.tray_by_id(TRAY_ID) {
            let _ = tray.set_icon(Some(if paused { greyed(&icon) } else { icon.clone() }));
        }
    }
    for (_, win) in app.webview_windows() {
        let _ = win.set_icon(icon.clone());
    }
}

/// Desaturated, half-transparent copy of the app icon for the paused state.
fn greyed(icon: &Image<'_>) -> Image<'static> {
    let rgba: Vec<u8> = icon
        .rgba()
        .as_chunks::<4>().0.iter()
        .flat_map(|p| {
            let l = (0.299 * p[0] as f32 + 0.587 * p[1] as f32 + 0.114 * p[2] as f32) as u8;
            [l, l, l, p[3] / 2]
        })
        .collect();
    Image::new_owned(rgba, icon.width(), icon.height())
}

pub fn set_capture_paused(app: &AppHandle, paused: bool) {
    // Keyboard/IME regression tests must never resume reading the user's clipboard.
    let paused = paused || cfg!(feature = "native-validation");
    app.state::<AppState>().set_capture_paused(paused);
    let _ = app.state::<TrayHandles>().pause.set_checked(paused);
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some(if paused { t("tray.tooltipPaused") } else { t("app.name") }));
        let queued = if let Some(controller) = ANIMATOR.get() {
            let mut state = controller.playback.lock().unwrap_or_else(|e| e.into_inner());
            if state.stopped { false } else {
                state.paused = paused;
                state.restart();
                controller.wake.notify_one();
                true
            }
        } else { false };
        if !queued
            && let Some(icon) = active_icon(app) {
                let _ = tray.set_icon(Some(if paused { greyed(&icon) } else { icon }));
            }
    }
    let _ = app.emit("capture://paused", serde_json::json!({ "paused": paused }));
    log::info!("clipboard capture paused={paused}");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sequence(colors: &[[u8; 4]]) -> Arc<IconSequence> {
        let frames: Vec<_> = colors.iter().enumerate().map(|(index, color)| IconFrame {
            image: Image::new_owned(color.to_vec(), 1, 1),
            delay: Duration::from_millis(100 + index as u64 * 250),
        }).collect();
        let paused = greyed(&frames[0].image);
        Arc::new(IconSequence { frames, paused })
    }

    #[test]
    fn tray_animation_delays_wrap_and_static_icons_remain_idle() {
        let mut state = Playback::new(sequence(&[[255, 0, 0, 255], [0, 0, 255, 255]]), false);
        let now = Instant::now();
        assert_eq!(state.frame().rgba(), &[255, 0, 0, 255]);
        state.due = None;
        state.displayed(now);
        assert_eq!(state.due, Some(now + Duration::from_millis(100)));
        assert_eq!(state.frame().rgba(), &[0, 0, 255, 255]);
        state.displayed(now);
        assert_eq!(state.due, Some(now + Duration::from_millis(350)));
        assert_eq!(state.index, 0);
        state.replace(sequence(&[[10, 20, 30, 255]]));
        state.due = None;
        state.displayed(now);
        assert!(state.due.is_none());
    }

    #[test]
    fn replacement_pause_resume_and_shutdown_invalidate_queued_frames() {
        let mut state = Playback::new(sequence(&[[255, 0, 0, 255], [0, 255, 0, 255]]), false);
        let queued = state.generation;
        state.pending = true;
        state.replace(sequence(&[[0, 0, 255, 255], [255, 255, 0, 255]]));
        assert!(!state.accepts(queued));
        assert!(state.pending, "replacement must wait for the one outstanding callback");
        assert_eq!(state.frame().rgba(), &[0, 0, 255, 255]);
        let queued = state.generation;
        state.paused = true;
        state.restart();
        assert!(!state.accepts(queued));
        let paused = state.frame();
        assert_eq!(paused.rgba()[0], paused.rgba()[1]);
        assert_eq!(paused.rgba()[1], paused.rgba()[2]);
        assert_eq!(paused.rgba()[3], 127);
        state.due = None;
        state.displayed(Instant::now());
        assert!(state.due.is_none(), "paused icon must not consume animation ticks");
        let queued = state.generation;
        state.paused = false;
        state.restart();
        assert!(!state.accepts(queued));
        assert_eq!(state.frame().rgba(), &[0, 0, 255, 255]);
        let queued = state.generation;
        state.stopped = true;
        assert!(!state.accepts(queued));
    }
}
