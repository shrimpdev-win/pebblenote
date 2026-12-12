use r2d2_sqlite::rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize, de::DeserializeOwned};

use crate::error::{AppError, AppResult};

pub const RETENTION_DAYS: &str = "retention_days";
pub const MAX_ITEMS: &str = "max_items";
pub const CAPTURE_IMAGES: &str = "capture_images";
pub const EXCLUDED_APPS: &str = "excluded_apps";
pub const THEME: &str = "theme";
pub const MODE: &str = "mode";
pub const THEMES: &[&str] = &["fluent", "paper", "neon", "aurora", "pop"];
pub const MODES: &[&str] = &["system", "light", "dark"];
pub const AUTOSTART: &str = "autostart";
/// Set once the welcome screen is finished; recording waits for it (PRD-0.2 C-01).
pub const ONBOARDING_DONE: &str = "onboarding_done";
pub const FONT_SIZE: &str = "font_size";
pub const LANGUAGE: &str = "language";
/// Opt-in Windows 11 Mica backdrop for the library/settings windows (Fluent theme only).
pub const WINDOW_MICA: &str = "window_mica";
/// Flyout outer position `[x, y]` (physical px) after the user moved it; absent = bottom-right.
pub const FLYOUT_POS: &str = "flyout_pos";
/// Flyout client size `[width, height]` in logical pixels, independent of monitor DPI.
pub const FLYOUT_SIZE: &str = "flyout_size";
/// Whether the persistent flyout stays above other windows.
pub const FLYOUT_PINNED: &str = "flyout_pinned";
pub const CLIPBOARD_COLORS: &str = "clipboard_colors";
pub const CLIPBOARD_TAB_DISPLAY: &str = "clipboard_tab_display";
pub const DEFAULT_NOTE_COLOR: &str = "default_note_color";
pub const DEFAULT_NOTE_BG: &str = "default_note_bg";
pub const DEFAULT_NOTE_BG_CHOICES: &str = "default_note_bg_choices";
pub const DEFAULT_NOTE_TRANSPARENT: &str = "default_note_transparent";
pub const DEFAULT_NOTE_OPACITY: &str = "default_note_opacity";
pub const NOTE_TITLE_ALWAYS_VISIBLE: &str = "note_title_always_visible";
/// Magnetic edges between note windows; absent = on, as before the setting existed.
pub const NOTE_SNAP: &str = "note_snap";
pub const NOTE_BACKGROUNDS: &str = "note_backgrounds";
pub const CUSTOM_APP_ICON: &str = "custom_app_icon";
pub const MAX_NOTE_BACKGROUNDS: usize = 64;
pub const FONT_SIZES: &[u32] = &[11, 12, 13, 14, 15, 16, 18, 20];
pub const DEFAULT_FONT_SIZE: u32 = 13;

// New installs keep a month of history (PRD-0.2 C-03); migration 9 pins 3 days/100 items for
// installs that already existed, so nobody's retention changes silently.
pub const DEFAULT_RETENTION_DAYS: u32 = 30;
pub const DEFAULT_MAX_ITEMS: u32 = 1000;
pub const DEFAULT_EXCLUDED_APPS: &[&str] = &["KeePass.exe", "KeePassXC.exe", "1Password.exe", "Bitwarden.exe"];

/// Optional overrides apply only to the clipboard window. An empty object resets all
/// three fields to theme defaults; updating this setting replaces the whole object.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct ClipboardColors {
    pub background: Option<String>,
    pub text: Option<String>,
    pub accent: Option<String>,
}

impl ClipboardColors {
    pub fn validate(&self) -> AppResult<()> {
        if [&self.background, &self.text, &self.accent].into_iter().flatten()
            .any(|value| !super::notes::is_hex_color(value))
        {
            return Err(AppError::Other(crate::i18n::t("err.invalidAppearance")));
        }
        Ok(())
    }
}

pub fn clipboard_colors(conn: &Connection) -> AppResult<ClipboardColors> {
    let colors: ClipboardColors = get_or(conn, CLIPBOARD_COLORS, ClipboardColors::default())?;
    colors.validate()?;
    Ok(colors)
}

pub fn validate_clipboard_tab_display(value: &str) -> AppResult<()> {
    if !matches!(value, "text" | "icon") {
        return Err(AppError::Other(crate::i18n::t("err.invalidAppearance")));
    }
    Ok(())
}

pub fn clipboard_tab_display(conn: &Connection) -> AppResult<String> {
    let value = get_or(conn, CLIPBOARD_TAB_DISPLAY, "text".to_string())?;
    validate_clipboard_tab_display(&value)?;
    Ok(value)
}

/// Settings are stored as JSON values keyed by string (PRD §7 `settings`).
pub fn get<T: DeserializeOwned>(conn: &Connection, key: &str) -> AppResult<Option<T>> {
    let raw: Option<String> = conn
        .query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| r.get(0))
        .optional()?;
    Ok(match raw {
        Some(s) => Some(serde_json::from_str(&s)?),
        None => None,
    })
}

pub fn get_or<T: DeserializeOwned>(conn: &Connection, key: &str, default: T) -> AppResult<T> {
    Ok(get(conn, key)?.unwrap_or(default))
}

pub fn set<T: Serialize>(conn: &Connection, key: &str, value: &T) -> AppResult<()> {
    conn.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, serde_json::to_string(value)?],
    )?;
    Ok(())
}

pub fn remove(conn: &Connection, key: &str) -> AppResult<()> {
    conn.execute("DELETE FROM settings WHERE key = ?1", [key])?;
    Ok(())
}

pub fn excluded_apps(conn: &Connection) -> AppResult<Vec<String>> {
    get_or(conn, EXCLUDED_APPS, DEFAULT_EXCLUDED_APPS.iter().map(|s| s.to_string()).collect())
}

pub fn default_note_color(conn: &Connection) -> AppResult<String> {
    let stored: Option<String> = get(conn, DEFAULT_NOTE_COLOR)?;
    Ok(stored.filter(|c| super::notes::is_note_color(c)).unwrap_or_else(|| "yellow".to_string()))
}

pub fn default_note_transparent(conn: &Connection) -> AppResult<bool> {
    get_or(conn, DEFAULT_NOTE_TRANSPARENT, false)
}

pub fn note_title_always_visible(conn: &Connection) -> AppResult<bool> {
    get_or(conn, NOTE_TITLE_ALWAYS_VISIBLE, false)
}

pub fn note_snap(conn: &Connection) -> AppResult<bool> {
    get_or(conn, NOTE_SNAP, true)
}

pub fn default_note_opacity(conn: &Connection) -> AppResult<u8> {
    super::notes::validate_opacity(get_or(conn, DEFAULT_NOTE_OPACITY, i64::from(super::notes::DEFAULT_BG_OPACITY))?)
}

pub fn default_note_bg(conn: &Connection) -> AppResult<Option<super::notes::Background>> {
    let stored = get::<Option<super::notes::Background>>(conn, DEFAULT_NOTE_BG)?.flatten();
    Ok(stored.filter(|b| crate::blob::is_valid_hash(&b.hash)).map(|b| b.sanitized()))
}

pub fn default_note_bg_choices(conn: &Connection) -> AppResult<Vec<String>> {
    let stored = get::<Vec<String>>(conn, DEFAULT_NOTE_BG_CHOICES)?
        .map(|choices| super::notes::validate_background_choices(&choices))
        .transpose()?;
    let Some(bg) = default_note_bg(conn)? else {
        return Ok(Vec::new());
    };
    Ok(match stored {
        Some(choices) if choices.contains(&bg.hash) => choices,
        _ => vec![bg.hash],
    })
}

/// Save a stable default selection. Random selection happens only when a note is created/applied.
pub fn set_default_note_background(conn: &Connection, bg: Option<&super::notes::Background>, choices: &[String]) -> AppResult<()> {
    let choices = super::notes::validate_background_choices(choices)?;
    if let Some(first) = choices.first() {
        let hash = bg.map(|b| &b.hash).filter(|h| choices.contains(h)).unwrap_or(first).clone();
        let next = super::notes::Background {
            hash,
            tint: bg.map_or(super::notes::DEFAULT_BG_TINT, |b| b.tint),
            blur: bg.is_some_and(|b| b.blur),
            pos: bg.map_or(50, |b| b.pos),
        }.sanitized();
        set(conn, DEFAULT_NOTE_BG, &next)?;
        set(conn, DEFAULT_NOTE_BG_CHOICES, &choices)?;
        for hash in choices.iter().rev() { add_note_background(conn, hash)?; }
    } else {
        remove(conn, DEFAULT_NOTE_BG)?;
        remove(conn, DEFAULT_NOTE_BG_CHOICES)?;
    }
    Ok(())
}

pub fn note_backgrounds(conn: &Connection) -> AppResult<Vec<String>> {
    let raw: Vec<String> = get_or(conn, NOTE_BACKGROUNDS, Vec::new())?;
    let mut out = Vec::new();
    for h in raw {
        if crate::blob::is_valid_hash(&h) && !out.contains(&h) && out.len() < MAX_NOTE_BACKGROUNDS {
            out.push(h);
        }
    }
    Ok(out)
}

pub fn add_note_background(conn: &Connection, hash: &str) -> AppResult<Vec<String>> {
    let mut list = note_backgrounds(conn)?;
    if crate::blob::is_valid_hash(hash) && !list.iter().any(|h| h == hash) {
        if list.len() >= MAX_NOTE_BACKGROUNDS {
            list.pop();
        }
        list.insert(0, hash.to_string());
        set(conn, NOTE_BACKGROUNDS, &list)?;
    }
    Ok(list)
}

pub fn remove_note_background(conn: &Connection, hash: &str) -> AppResult<Vec<String>> {
    let tx = conn.unchecked_transaction()?;
    let mut list = note_backgrounds(&tx)?;
    list.retain(|h| h != hash);
    let background = default_note_bg(&tx)?;
    let mut choices = default_note_bg_choices(&tx)?;
    choices.retain(|h| h != hash);
    set_default_note_background(&tx, background.as_ref(), &choices)?;
    set(&tx, NOTE_BACKGROUNDS, &list)?;
    tx.commit()?;
    Ok(list)
}

pub fn custom_app_icon(conn: &Connection) -> AppResult<Option<String>> {
    let stored = get::<Option<String>>(conn, CUSTOM_APP_ICON)?.flatten();
    Ok(stored.filter(|h| crate::blob::is_valid_hash(h)))
}

/// Blob hashes referenced by user settings (saved note backgrounds, default background, custom app icon).
pub fn referenced_blobs(conn: &Connection) -> AppResult<std::collections::HashSet<String>> {
    // UI helpers sanitize/truncate lists. GC must retain every persisted reference and
    // stop entirely on an unreadable or malformed value instead of treating it as empty.
    let mut refs: std::collections::HashSet<String> = get_or::<Vec<String>>(conn, NOTE_BACKGROUNDS, Vec::new())?.into_iter().collect();
    refs.extend(get_or::<Vec<String>>(conn, DEFAULT_NOTE_BG_CHOICES, Vec::new())?);
    if let Some(bg) = get::<Option<super::notes::Background>>(conn, DEFAULT_NOTE_BG)?.flatten() {
        refs.insert(bg.hash);
    }
    if let Some(icon) = get::<Option<String>>(conn, CUSTOM_APP_ICON)?.flatten() {
        refs.insert(icon);
    }
    if refs.iter().any(|hash| !crate::blob::is_valid_hash(hash)) {
        return Err(AppError::Other("Invalid settings image reference; image cleanup was skipped".into()));
    }
    Ok(refs)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::migrations;

    #[test]
    fn references_fail_closed_and_preserve_entries_beyond_gallery_display_limit() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrations::run(&mut conn).unwrap();
        let hashes: Vec<_> = (0..MAX_NOTE_BACKGROUNDS + 1).map(|n| format!("{n:064x}")).collect();
        set(&conn, NOTE_BACKGROUNDS, &hashes).unwrap();
        assert_eq!(note_backgrounds(&conn).unwrap().len(), MAX_NOTE_BACKGROUNDS);
        assert_eq!(referenced_blobs(&conn).unwrap().len(), hashes.len());
        remove(&conn, NOTE_BACKGROUNDS).unwrap();
        for key in [NOTE_BACKGROUNDS, DEFAULT_NOTE_BG, DEFAULT_NOTE_BG_CHOICES, CUSTOM_APP_ICON] {
            conn.execute("INSERT INTO settings(key,value) VALUES (?1,'broken')", [key]).unwrap();
            assert!(referenced_blobs(&conn).is_err());
            remove(&conn, key).unwrap();
        }
        set(&conn, CUSTOM_APP_ICON, &"../../invalid").unwrap();
        assert!(referenced_blobs(&conn).is_err());
        conn.execute("DROP TABLE settings", []).unwrap();
        assert!(referenced_blobs(&conn).is_err());
    }

    #[test]
    fn removing_background_rolls_back_gallery_when_default_is_unreadable() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrations::run(&mut conn).unwrap();
        let hash = "a".repeat(64);
        add_note_background(&conn, &hash).unwrap();
        conn.execute("INSERT INTO settings(key,value) VALUES (?1,'broken')", [DEFAULT_NOTE_BG]).unwrap();
        assert!(remove_note_background(&conn, &hash).is_err());
        assert_eq!(note_backgrounds(&conn).unwrap(), vec![hash]);
    }

    #[test]
    fn removing_a_default_candidate_preserves_other_choices_and_existing_notes() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrations::run(&mut conn).unwrap();
        let choices = vec!["a".repeat(64), "b".repeat(64), "c".repeat(64)];
        let bg = super::super::notes::Background { hash: choices[0].clone(), tint: 42, blur: true, pos: 100 };
        set_default_note_background(&conn, Some(&bg), &choices).unwrap();
        let note = super::super::notes::create(&conn, &super::super::notes::NewNote::default()).unwrap();
        super::super::notes::set_background_with_choices(&conn, note.id, Some(&bg), &choices).unwrap();
        remove_note_background(&conn, &choices[0]).unwrap();
        assert_eq!(default_note_bg_choices(&conn).unwrap(), choices[1..]);
        let remaining = default_note_bg(&conn).unwrap().unwrap();
        assert_eq!((remaining.hash, remaining.tint, remaining.blur, remaining.pos), (choices[1].clone(), 42, true, 100));
        let unchanged = super::super::notes::get(&conn, note.id).unwrap().unwrap();
        assert_eq!(unchanged.bg_hash, Some(choices[0].clone()));
        assert_eq!(unchanged.bg_choices, choices);
        remove_note_background(&conn, &choices[1]).unwrap();
        remove_note_background(&conn, &choices[2]).unwrap();
        assert!(default_note_bg(&conn).unwrap().is_none());
        assert!(default_note_bg_choices(&conn).unwrap().is_empty());
    }

    #[test]
    fn default_background_preserves_selected_candidate_and_gallery_order_and_reconciles_stale_choices() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrations::run(&mut conn).unwrap();
        let choices = vec!["a".repeat(64), "b".repeat(64), "c".repeat(64)];
        let bg = super::super::notes::Background { hash: choices[1].clone(), tint: 30, blur: true, pos: 0 };
        set_default_note_background(&conn, Some(&bg), &choices).unwrap();
        assert_eq!(default_note_bg(&conn).unwrap(), Some(bg));
        assert_eq!(default_note_bg_choices(&conn).unwrap(), choices);
        assert_eq!(note_backgrounds(&conn).unwrap(), choices);
        // Removing the second candidate keeps the remaining pool and promotes the first candidate.
        remove_note_background(&conn, &choices[1]).unwrap();
        assert_eq!(default_note_bg(&conn).unwrap().unwrap().hash, choices[0]);
        assert_eq!(default_note_bg_choices(&conn).unwrap(), vec![choices[0].clone(), choices[2].clone()]);
        // Direct overwrites or removals of DEFAULT_NOTE_BG never leave default_note_bg_choices inconsistent.
        let replacement = super::super::notes::Background { hash: "d".repeat(64), tint: 50, blur: false, pos: 50 };
        set(&conn, DEFAULT_NOTE_BG, &replacement).unwrap();
        assert_eq!(default_note_bg_choices(&conn).unwrap(), vec![replacement.hash]);
        remove(&conn, DEFAULT_NOTE_BG).unwrap();
        assert!(default_note_bg_choices(&conn).unwrap().is_empty());
    }

    #[test]
    fn roundtrip_and_overwrite() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrations::run(&mut conn).unwrap();

        assert_eq!(get::<u32>(&conn, RETENTION_DAYS).unwrap(), None);
        assert_eq!(get_or(&conn, RETENTION_DAYS, DEFAULT_RETENTION_DAYS).unwrap(), DEFAULT_RETENTION_DAYS);
        set(&conn, RETENTION_DAYS, &30u32).unwrap();
        set(&conn, RETENTION_DAYS, &7u32).unwrap();
        assert_eq!(get::<u32>(&conn, RETENTION_DAYS).unwrap(), Some(7));

        assert_eq!(excluded_apps(&conn).unwrap().len(), DEFAULT_EXCLUDED_APPS.len());
        let apps = vec!["KeePass.exe".to_string()];
        set(&conn, EXCLUDED_APPS, &apps).unwrap();
        assert_eq!(excluded_apps(&conn).unwrap(), apps);

        let h1 = "a".repeat(64);
        let h2 = "b".repeat(64);
        let h3 = "c".repeat(64);
        add_note_background(&conn, &h1).unwrap();
        add_note_background(&conn, &h2).unwrap();
        assert_eq!(note_backgrounds(&conn).unwrap(), vec![h2.clone(), h1.clone()]);
        set(&conn, DEFAULT_NOTE_BG, &Some(super::super::notes::Background { hash: h1.clone(), tint: 64, blur: false, pos: 50 })).unwrap();
        set(&conn, CUSTOM_APP_ICON, &Some(h3.clone())).unwrap();
        let refs = referenced_blobs(&conn).unwrap();
        assert!(refs.contains(&h1) && refs.contains(&h2) && refs.contains(&h3));
        remove_note_background(&conn, &h1).unwrap();
        assert!(default_note_bg(&conn).unwrap().is_none());
    }
}
