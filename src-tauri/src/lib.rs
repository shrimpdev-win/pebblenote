mod autostart;
mod backup;
mod blob;
mod bulk;
mod clip_zip;
mod clipboard;
mod commands;
mod db;
mod desk;
mod items;
mod diagnostics;
mod drafts;
mod error;
mod exclusions;
mod export;
mod flyout;
mod housekeeping;
mod i18n;
mod imaging;
mod lifecycle;
mod msix;
mod note_panel;
mod note_snap;
mod passive_show;
mod ocr;
mod panels;
mod paths;
mod protocol;
mod recovery;
mod retention;
mod session;
mod shortcuts;
mod startup;
mod state;
mod stickies;
mod storage;
mod storage_usage;
mod tag_panel;
mod tray;
mod webview_memory;
mod native_activity;
#[cfg(feature = "native-validation")]
mod validation;
#[cfg(test)]
mod perf_tests;

use tauri::{Manager, RunEvent};
use tauri_plugin_autostart::MacosLauncher;
use tauri_plugin_log::{RotationStrategy, Target, TargetKind, TimezoneStrategy};

use crate::paths::AppPaths;
use crate::state::AppState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    if let Err(error) = msix::prepare_runtime() {
        msix::report_startup_error(&error);
        std::process::exit(1);
    }
    #[cfg(feature = "native-validation")]
    validation::initialize().expect("isolated native validation profile is required");
    // Windows' language until the stored setting is read, so startup failures are readable.
    i18n::set(i18n::Lang::resolve("system"));
    let paths = match AppPaths::resolve() {
        Ok(paths) => paths,
        Err(error) => {
            startup::show_error(&error.to_string());
            std::process::exit(1);
        }
    };
    startup::install_panic_hook(&paths.logs);

    tauri::Builder::default()
        // Must be registered first so a second launch is forwarded before anything else runs.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            // A second launch forwards its arguments: `--settings`, `--library`, `--new-note`.
            match args.get(1).map(String::as_str) {
                Some("--settings") => panels::open_settings(app),
                Some("--library") => panels::open_library(app),
                Some("--new-note") => stickies::spawn_new(app),
                _ => flyout::show(app),
            }
        }))
        .plugin(
            tauri_plugin_log::Builder::new()
                .targets([
                    Target::new(TargetKind::Stdout),
                    Target::new(TargetKind::Folder { path: paths.logs.clone(), file_name: Some("pebblenote".into()) }),
                ])
                .level(log::LevelFilter::Info)
                .timezone_strategy(TimezoneStrategy::UseLocal)
                // Keep weeks of history for support: 5 × 1 MB instead of one 40 KB file
                // that is deleted whenever it fills up (PRD-0.2 A-08).
                .max_file_size(1_000_000)
                .rotation_strategy(RotationStrategy::KeepSome(5))
                .build(),
        )
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, None))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .register_asynchronous_uri_scheme_protocol(protocol::SCHEME, protocol::handle)
        .setup(move |app| {
            if let Err(error) = setup(app, &paths) {
                startup::report(&error, &paths.root, &paths.logs);
                std::process::exit(1);
            }
            Ok(())
        })
        .invoke_handler({
            tauri::generate_handler![
                #[cfg(feature = "native-validation")]
                validation::validation_control,
                commands::app_info,
                commands::capture_set_paused,
                commands::capture_health,
                commands::clips_list,
                commands::clips_stats,
                commands::clip_copy,
                commands::clip_copy_path,
            commands::clip_copy_image_text,
                commands::clip_paste,
                commands::clip_pin,
                commands::clip_delete,
                commands::clip_detail,
                commands::tags_list,
                commands::tag_create,
                commands::tag_update,
                commands::tag_delete,
                commands::clip_tag_toggle,
                commands::clips_tag_many,
                tag_panel::tag_panel_toggle,
                tag_panel::tag_panel_fit,
                tag_panel::tag_panel_close,
                tag_panel::tag_panel_get_filter,
                tag_panel::tag_panel_set_filter,
                tag_panel::bulk_panel_sync,
                tag_panel::bulk_panel_get_state,
                tag_panel::bulk_panel_fit,
                tag_panel::bulk_panel_action,
                bulk::clips_pin_many,
                bulk::notes_bulk,
                bulk::notes_trash_ids,
                commands::flyout_hide,
                commands::clip_paste_plain,
                commands::clip_drop_to_desktop,
                flyout::flyout_pinned,
                flyout::flyout_set_pinned,
                flyout::flyout_reset_position,
                commands::shortcuts_get,
                commands::shortcut_set,
                commands::note_get,
                commands::note_create,
                stickies::note_surface_ready,
                note_snap::note_match_neighbor_size,
                note_panel::note_panel_toggle,
                note_panel::note_panel_fit,
                note_panel::note_panel_close,
                desk::note_desk_attach,
                desk::note_desk_detach,
                items::note_items_list,
                items::note_items_pick,
                items::note_item_open,
                items::note_item_reveal,
                items::note_item_remove,
                items::note_item_move,
                items::note_item_icon,
                commands::note_update_content,
                commands::note_save,
                commands::note_draft_get,
                commands::note_draft_put,
                lifecycle::note_flush_ack,
                commands::note_patch,
                commands::note_hide,
                commands::note_delete,
                commands::notes_toggle_all,
                commands::clip_to_note,
                commands::blob_put,
                commands::notes_list,
                commands::notes_page,
                commands::note_show,
                commands::note_restore,
                commands::note_purge,
                commands::settings_get_all,
                exclusions::list_exclusion_candidates,
                exclusions::pick_excluded_app,
                exclusions::set_app_exclusion,
                exclusions::upsert_app_rule,
                exclusions::remove_app_rule,
                commands::autostart_refresh,
                commands::autostart_set,
                commands::onboarding_finish,
                commands::settings_update,
                commands::settings_pick_backgrounds,
                commands::settings_background_from_clipboard,
                commands::settings_remove_background,
                commands::notes_apply_background_all,
                commands::notes_count_active,
                commands::notes_apply_color_all,
                commands::notes_apply_transparency_all,
                commands::notes_apply_opacity_all,
                commands::settings_pick_app_icon,
                commands::settings_app_icon_from_clipboard,
                commands::shortcuts_suspend,
                commands::shortcuts_resume,
                commands::shortcut_reset,
                commands::data_open_folder,
                commands::data_open_logs,
            commands::open_licenses,
                commands::open_update_page,
                commands::diagnostics_copy,
                commands::data_storage_usage,
                commands::data_backup,
                commands::clips_clear,
                commands::open_panel,
                commands::clip_save_file,
                clip_zip::clips_save_zip,
                commands::clip_paste_as_file,
                commands::clip_open_link,
                commands::data_export,
                commands::data_import,
                commands::data_backups,
                commands::data_backup_status,
                commands::data_restore,
                stickies::notes_all_hidden,
                stickies::note_open_url,
                stickies::note_pick_background,
                stickies::note_background_from_clipboard,
            ]
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            // Closing the last window must not quit; only the tray "종료" item exits (PRD F1-7).
            match event {
                RunEvent::ExitRequested { code: None, api, .. } => api.prevent_exit(),
                RunEvent::Exit => {
                    session::flush_on_exit(app);
                    session::stop();
                    clipboard::paste::stop_foreground_tracking(app);
                    tray::shutdown_animation();
                }
                _ => {}
            }
        });
}

/// Opens the data and builds every long-lived part of the app. Any error is reported to the
/// user by the caller, so this must not show its own dialogs (PRD-0.2 A-01).
fn setup(app: &mut tauri::App, paths: &AppPaths) -> error::AppResult<()> {
    // The single-instance plugin has already forwarded secondary launches. Hold OS
    // ownership before migration/recovery, and retain it until process exit.
    app.manage(recovery::ProfileLock::acquire(&paths.root)?);
    paths.ensure()?;
    let migration = paths.migrate_legacy()?;
    if let Some(source) = migration.source {
        log::info!("data migration complete; originals preserved in {source}");
    }
    for source in migration.preserved_sources {
        log::info!("legacy data retained: {source}");
    }
    if backup::apply_pending_restore(paths)? {
        log::info!("database restored from backup");
    }
    housekeeping::startup(paths);
    let pool = db::open(&paths.db)?;
    #[cfg(feature = "native-validation")]
    validation::prepare(app.handle(), &pool)?;
    {
        let conn = pool.get()?;
        let language: String = db::settings::get_or(&conn, db::settings::LANGUAGE, "system".to_string())?;
        i18n::set(i18n::Lang::resolve(&language));
        // An unreadable value keeps the long-standing behaviour: notes snap.
        note_snap::set_enabled(db::settings::note_snap(&conn).unwrap_or(true));
    }
    autostart::initialize(app.handle());
    app.manage(AppState::new(pool, paths.clone()));
    autostart::refresh_in_background(app.handle());
    #[cfg(feature = "native-validation")]
    app.state::<AppState>().set_capture_paused(true);
    tray::init(app.handle())?;
    #[cfg(feature = "native-validation")]
    validation::record("tray_ready", serde_json::json!({}));
    // Nothing is recorded before the user agrees on the welcome screen (PRD-0.2 C-01).
    // Isolated validation profiles are synthetic and always paused, so they skip it.
    let onboarded: bool = db::settings::get_or(&*app.state::<AppState>().pool.get()?, db::settings::ONBOARDING_DONE, false)?;
    if !onboarded && !cfg!(feature = "native-validation") {
        tray::set_capture_paused(app.handle(), true);
        panels::open_welcome(app.handle());
    }
    flyout::create(app.handle())?;
    clipboard::paste::start_foreground_tracking(app.handle())?;
    shortcuts::init(app.handle());
    session::start(app.handle());
    desk::start(app.handle());
    if let Err(e) = stickies::restore_staggered(app.handle()) {
        log::warn!("restore notes: {e}");
    }
    ocr::start(app.handle());
    clipboard::start(app.handle());
    retention::start(app.handle());
    log::info!("PebbleNote {} started", app.package_info().version);
    #[cfg(feature = "native-validation")]
    validation::record("setup_complete", serde_json::json!({}));
    Ok(())
}

/// Re-labels native UI (tray menu, window titles) after the language setting changes.
/// Webview content updates itself from the `settings://changed` event.
pub(crate) fn apply_language(app: &tauri::AppHandle) {
    tray::retranslate(app);
    for (label, window) in app.webview_windows() {
        let key = match label.as_str() {
            flyout::LABEL => "title.flyout",
            panels::LIBRARY => "title.library",
            panels::SETTINGS => "title.settings",
            panels::WELCOME => "title.welcome",
            tag_panel::LABEL => "title.tagPanel",
            tag_panel::BULK_LABEL => "title.bulkPanel",
            l if l.starts_with("note-") => "title.note",
            _ => continue,
        };
        let _ = window.set_title(&i18n::t(key));
    }
}
