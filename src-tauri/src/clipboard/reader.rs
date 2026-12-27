use std::time::Duration;

use clipboard_win::{Clipboard, formats, raw};

use crate::error::{AppError, AppResult};
use crate::imaging::MAX_IMAGE_BYTES;
use crate::state::{AppState, CapturePolicy};
use super::source::{self, SourceApp};

/// UTF-16 byte budget for CF_UNICODETEXT (≈ 5 MB of text, PRD F2-10).
const MAX_TEXT_UTF16_BYTES: usize = 10 * 1024 * 1024;
/// CF_HTML kept next to a text clip (PRD F2-3). Larger markup is dropped; the text is still stored.
pub const MAX_HTML_BYTES: usize = 2 * 1024 * 1024;
const OPEN_ATTEMPTS: usize = 3;
const OPEN_RETRY_DELAY: Duration = Duration::from_millis(50);
const MAX_FILES_BYTES: usize = 2 * 1024 * 1024;
const MAX_FILE_COUNT: usize = 4096;
pub const SELF_WRITE_FORMAT: &str = "PebbleNote.SelfWrite.v1";

pub enum ImageData {
    Png(Vec<u8>),
    Dib(Vec<u8>),
}

pub enum Payload {
    /// Plain text plus the CF_HTML fragment when the source app provided one (PRD F2-3).
    Text { text: String, html: Option<String> },
    Image { data: ImageData, origin_url: Option<String> },
    Files(Vec<String>),
}

pub enum Outcome {
    Captured { payload: Payload, source: SourceApp },
    Skipped(&'static str),
}

enum PayloadOutcome { Captured(Payload), Skipped(&'static str) }

impl Payload {
    pub fn fingerprint(&self) -> String {
        match self {
            Self::Text { text, html } => text_fingerprint(text, html.as_deref()),
            Self::Files(paths) => files_fingerprint(paths),
            Self::Image { data, .. } => image_fingerprint(match data { ImageData::Png(b) | ImageData::Dib(b) => b }),
        }
    }

    pub fn resident_bytes(&self) -> usize {
        match self {
            Self::Text { text, html } => text.capacity().saturating_add(html.as_ref().map_or(0, String::capacity)),
            Self::Image { data, origin_url } => {
                let bytes = match data { ImageData::Png(b) | ImageData::Dib(b) => b.capacity() };
                bytes.saturating_add(origin_url.as_ref().map_or(0, String::capacity))
            }
            Self::Files(paths) => paths.iter().fold(paths.capacity() * std::mem::size_of::<String>(), |n, p| n.saturating_add(p.capacity())),
        }
    }
}

pub fn text_fingerprint(text: &str, html: Option<&str>) -> String {
    super::content_hash(&format!("text\0{text}\0{}", html.unwrap_or_default().trim()))
}
pub fn files_fingerprint(paths: &[String]) -> String {
    let mut paths = paths.to_vec();
    paths.sort();
    super::content_hash(&format!("files\0{}", paths.join("\n")))
}
pub fn image_fingerprint(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(bytes))
}

/// Registered clipboard format ids, resolved once per watcher thread.
pub struct Formats {
    gif: Option<u32>,
    mime_gif: Option<u32>,
    png: Option<u32>,
    html: Option<u32>,
    exclude: Option<u32>,
    can_include: Option<u32>,
    viewer_ignore: Option<u32>,
    self_write: Option<u32>,
}

impl Formats {
    pub fn register() -> Self {
        let reg = |name: &str| raw::register_format(name).map(|f| f.get());
        Self {
            gif: reg("GIF"),
            mime_gif: reg("image/gif"),
            png: reg("PNG"),
            html: reg("HTML Format"),
            exclude: reg("ExcludeClipboardContentFromMonitorProcessing"),
            can_include: reg("CanIncludeInClipboardHistory"),
            viewer_ignore: reg("Clipboard Viewer Ignore"),
            self_write: reg(SELF_WRITE_FORMAT),
        }
    }
}

fn avail(format: Option<u32>) -> bool {
    format.is_some_and(raw::is_format_avail)
}

pub fn open_with_retry() -> AppResult<Clipboard> {
    let mut last = None;
    for attempt in 0..OPEN_ATTEMPTS {
        match Clipboard::new() {
            Ok(c) => return Ok(c),
            Err(e) => last = Some(e),
        }
        if attempt + 1 < OPEN_ATTEMPTS {
            std::thread::sleep(OPEN_RETRY_DELAY);
        }
    }
    Err(AppError::Other(format!("clipboard busy: {}", last.map(|e| e.to_string()).unwrap_or_default())))
}

/// The native adapter owns the clipboard lock for metadata, policy and payload validation.
trait SnapshotAccess {
    fn sequence(&mut self) -> Option<u32>;
    fn source(&mut self) -> SourceApp;
    fn own_marker(&mut self) -> Vec<String>;
    fn payload(&mut self, images: bool) -> AppResult<PayloadOutcome>;
}

struct LockedClipboard<'a> { _lock: Clipboard, fmts: &'a Formats, state: &'a AppState }
impl SnapshotAccess for LockedClipboard<'_> {
    fn sequence(&mut self) -> Option<u32> { raw::seq_num().map(|s| s.get()) }
    fn source(&mut self) -> SourceApp { source::detect(raw::get_owner().map(|p| p.as_ptr())) }
    fn own_marker(&mut self) -> Vec<String> {
        let Some(format) = self.fmts.self_write.filter(|f| raw::is_format_avail(*f)) else { return Vec::new() };
        // GlobalSize may include allocator padding after the requested marker bytes.
        let Some(bytes) = read_bytes(format, 512) else { return Vec::new() };
        if !self.state.is_self_write_marker(bytes.get(..12).unwrap_or_default()) { return Vec::new(); }
        bytes[12..].as_chunks::<64>().0.iter().filter_map(|part| std::str::from_utf8(part).ok().map(str::to_owned)).collect()
    }
    fn payload(&mut self, images: bool) -> AppResult<PayloadOutcome> { read_payload(self.fmts, images) }
}

pub fn read(fmts: &Formats, state: &AppState) -> AppResult<Outcome> {
    let mut access = LockedClipboard { _lock: open_with_retry()?, fmts, state };
    read_consistent(&mut access, &state.capture_policy(), |seq| state.is_self_write(seq))
}

fn read_consistent(access: &mut impl SnapshotAccess, policy: &CapturePolicy, own_sequence: impl Fn(u32) -> bool) -> AppResult<Outcome> {
    if policy.paused { return Ok(Outcome::Skipped("capture_paused")); }
    let Some(excluded) = &policy.excluded else { return Ok(Outcome::Skipped("privacy_policy_unavailable")); };
    let Some(sequence) = access.sequence() else { return Ok(Outcome::Skipped("sequence_unavailable")); };
    if own_sequence(sequence) { return Ok(Outcome::Skipped("self_write")); }
    let own_fingerprints = access.own_marker();
    let source = access.source();
    // The exclusion list is checked against the clipboard owner, or against the foreground app
    // when no window owns the clipboard (`source::resolve`). An app that cannot be identified
    // cannot safely bypass a configured list. A recorded owner-less clip carries no app or title.
    if let Some(reason) = source.exclusion_skip_reason(excluded) {
        return Ok(Outcome::Skipped(reason));
    }
    let result = access.payload(policy.images)?;
    // Delayed rendering can modify the clipboard even while it is open. Never join metadata
    // from one generation with data from another generation.
    if access.sequence() != Some(sequence) { return Ok(Outcome::Skipped("snapshot_changed")); }
    Ok(match result {
        PayloadOutcome::Captured(payload) => {
            if !own_fingerprints.is_empty() && own_fingerprints.contains(&payload.fingerprint()) {
                Outcome::Skipped("self_write")
            } else { Outcome::Captured { payload, source } }
        }
        PayloadOutcome::Skipped(reason) => Outcome::Skipped(reason),
    })
}

/// Reads only while LockedClipboard is alive. Text wins over bitmap representations.
fn read_payload(fmts: &Formats, capture_images: bool) -> AppResult<PayloadOutcome> {

    if avail(fmts.exclude) || avail(fmts.viewer_ignore) {
        return Ok(PayloadOutcome::Skipped("privacy_marker"));
    }
    if avail(fmts.can_include) {
        let flag = read_bytes(fmts.can_include.unwrap(), 64);
        if flag.as_ref().and_then(|b| b.get(..4)).is_none_or(|b| b.iter().all(|v| *v == 0)) {
            return Ok(PayloadOutcome::Skipped("history_privacy_flag"));
        }
    }

    if raw::is_format_avail(formats::CF_HDROP) {
        if !within_size(formats::CF_HDROP, MAX_FILES_BYTES) { return Ok(PayloadOutcome::Skipped("file_list_too_large")); }
        let mut files = Vec::new();
        if raw::get_file_list(&mut files).is_ok() && !files.is_empty() {
            if files.len() > MAX_FILE_COUNT { return Ok(PayloadOutcome::Skipped("file_list_too_large")); }
            return Ok(PayloadOutcome::Captured(Payload::Files(files)));
        }
    }

    if raw::is_format_avail(formats::CF_UNICODETEXT) {
        if !within_size(formats::CF_UNICODETEXT, MAX_TEXT_UTF16_BYTES) {
            return Ok(PayloadOutcome::Skipped("text_too_large"));
        }
        let mut buf = Vec::new();
        raw::get_string(&mut buf).map_err(|e| AppError::Other(format!("read text: {e}")))?;
        let text = String::from_utf8_lossy(&buf).into_owned();
        if !text.trim().is_empty() {
            return Ok(PayloadOutcome::Captured(Payload::Text { text, html: read_html_fragment(fmts) }));
        }
    }

    if !capture_images {
        return Ok(PayloadOutcome::Skipped("image_capture_disabled"));
    }
    let mut saw_avail = false;
    let mut saw_too_large = false;
    let mut last_err = None;
    for format in [fmts.gif, fmts.mime_gif, fmts.png, Some(formats::CF_DIBV5), Some(formats::CF_DIB)].into_iter().flatten() {
        if !raw::is_format_avail(format) {
            continue;
        }
        saw_avail = true;
        if !within_size(format, MAX_IMAGE_BYTES) {
            saw_too_large = true;
            continue;
        }
        let mut bytes = Vec::new();
        match raw::get_vec(format, &mut bytes) {
            Ok(_) if bytes.len() > MAX_IMAGE_BYTES => {
                saw_too_large = true;
                continue;
            }
            Ok(_) => {
                let valid = if Some(format) == fmts.gif || Some(format) == fmts.mime_gif {
                    crate::imaging::is_gif(&bytes)
                } else if Some(format) == fmts.png {
                    crate::imaging::is_png(&bytes)
                } else {
                    bytes.len() >= 40
                };
                if valid {
                    let is_encoded = [fmts.gif, fmts.mime_gif, fmts.png].into_iter().flatten().any(|f| f == format);
                    let data = if is_encoded { ImageData::Png(bytes) } else { ImageData::Dib(bytes) };
                    return Ok(PayloadOutcome::Captured(Payload::Image { data, origin_url: read_html_img_src(fmts) }));
                }
            }
            Err(e) => last_err = Some(AppError::Other(format!("read image: {e}"))),
        }
    }
    if !saw_avail {
        return Ok(PayloadOutcome::Skipped("no_supported_format"));
    }
    if saw_too_large {
        return Ok(PayloadOutcome::Skipped("image_too_large"));
    }
    if let Some(err) = last_err {
        return Err(err);
    }
    Ok(PayloadOutcome::Skipped("no_supported_format"))
}

fn within_size(format: u32, max: usize) -> bool { raw::size(format).is_some_and(|s| s.get() <= max) }

fn read_bytes(format: u32, max: usize) -> Option<Vec<u8>> {
    if !within_size(format, max) { return None; }
    let mut buf = Vec::new();
    raw::get_vec(format, &mut buf).ok()?;
    (buf.len() <= max).then_some(buf)
}

/// The `HTML Format` fragment (between StartFragment/EndFragment) of a text copy, if present,
/// within the size cap and actually carrying markup.
fn read_html_fragment(fmts: &Formats) -> Option<String> {
    let format = fmts.html.filter(|f| raw::is_format_avail(*f))?;
    let buf = read_bytes(format, MAX_HTML_BYTES)?;
    html_fragment(&buf).map(str::to_owned)
}

/// CF_HTML offsets are byte offsets into the entire payload, not into the body. Parse the
/// small header first; slices and UTF-8 conversion remain checked for every malformed input.
fn html_fragment(bytes: &[u8]) -> Option<&str> {
    if bytes.len() > MAX_HTML_BYTES { return None; }
    let header_end = bytes.iter().position(|b| *b == b'<').unwrap_or(bytes.len()).min(8192);
    let header = std::str::from_utf8(bytes.get(..header_end)?).ok()?;
    let offset = |name: &str| -> Option<usize> {
        let mut values = header.lines().filter_map(|line| line.strip_prefix(name));
        let value = values.next()?.trim();
        if values.next().is_some() || value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) { return None; }
        value.parse().ok()
    };
    let (start, end) = (offset("StartFragment:")?, offset("EndFragment:")?);
    if start < header_end || start > end { return None; }
    let fragment = std::str::from_utf8(bytes.get(start..end)?).ok()?.trim_matches('\0').trim();
    fragment.contains('<').then_some(fragment)
}

/// Browsers put an <img src> fragment next to copied images (PRD F2-A2).
fn read_html_img_src(fmts: &Formats) -> Option<String> {
    let format = fmts.html.filter(|f| raw::is_format_avail(*f))?;
    let buf = read_bytes(format, MAX_HTML_BYTES)?;
    img_src(html_fragment(&buf)?)
}

pub fn img_src(html: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let img = lower.find("<img")?;
    let src = img + lower[img..].find("src=")? + 4;
    let quote = html[src..].chars().next()?;
    let (start, end) = if quote == '"' || quote == '\'' {
        (src + 1, src + 1 + html[src + 1..].find(quote)?)
    } else {
        (src, src + html[src..].find(|c: char| c.is_whitespace() || c == '>')?)
    };
    let url = &html[start..end];
    (url.starts_with("http://") || url.starts_with("https://")).then(|| url.replace("&amp;", "&"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;

    fn html_payload(fragment: &str) -> Vec<u8> {
        let prefix = "<html><body><!--StartFragment-->";
        let suffix = "<!--EndFragment--></body></html>";
        let header = |start: usize, end: usize| format!("Version:0.9\r\nStartFragment:{start:010}\r\nEndFragment:{end:010}\r\n");
        let start = header(0, 0).len() + prefix.len();
        format!("{}{prefix}{fragment}{suffix}", header(start, start + fragment.len())).into_bytes()
    }

    #[test]
    fn safe_html_parser_preserves_multibyte_fragment_and_rejects_bad_offsets() {
        let valid = html_payload("<b>한글 🌿</b>");
        assert_eq!(html_fragment(&valid), Some("<b>한글 🌿</b>"));
        for offsets in [
            "StartFragment:1000000\r\nEndFragment:1000003",
            "StartFragment:-1\r\nEndFragment:99",
            "StartFragment:999\r\nEndFragment:1",
            "StartFragment:9999999999999999999999999999999\r\nEndFragment:9999999999999999999999999999999",
            "StartFragment:0\r\nEndFragment:5",
            "StartFragment:64",
        ] {
            assert!(html_fragment(format!("Version:0.9\r\n{offsets}\r\n<b>x</b>").as_bytes()).is_none());
        }
        let mut invalid = html_payload("<b>x</b>");
        let pos = invalid.iter().position(|b| *b == b'x').unwrap();
        invalid[pos] = 0xff;
        assert!(html_fragment(&invalid).is_none());
        assert!(html_fragment(&valid[..valid.len() / 2]).is_none());
    }

    #[test]
    fn html_size_limit_and_invalid_utf8_boundary_are_checked() {
        let mut at_limit = html_payload("<b>x</b>");
        at_limit.resize(MAX_HTML_BYTES, 0);
        assert_eq!(html_fragment(&at_limit), Some("<b>x</b>"));
        at_limit.push(0);
        assert!(html_fragment(&at_limit).is_none());
        let valid = String::from_utf8(html_payload("<b>한글</b>")).unwrap();
        let start = valid.find('한').unwrap() + 1;
        let end = valid.find("</b>").unwrap() + 4;
        let bad = valid.lines().map(|line| {
            if line.starts_with("StartFragment:") { format!("StartFragment:{start:010}") }
            else if line.starts_with("EndFragment:") { format!("EndFragment:{end:010}") }
            else { line.to_string() }
        }).collect::<Vec<_>>().join("\r\n");
        assert!(html_fragment(bad.as_bytes()).is_none());
    }

    struct FakeClipboard { seq: VecDeque<Option<u32>>, source: SourceApp, marker: Vec<String>, reads: usize, fail: bool }
    impl SnapshotAccess for FakeClipboard {
        fn sequence(&mut self) -> Option<u32> { self.seq.pop_front().flatten() }
        fn source(&mut self) -> SourceApp { self.source.clone() }
        fn own_marker(&mut self) -> Vec<String> { self.marker.clone() }
        fn payload(&mut self, _: bool) -> AppResult<PayloadOutcome> {
            self.reads += 1;
            if self.fail { return Err(AppError::Other("synthetic read failure".into())); }
            Ok(PayloadOutcome::Captured(Payload::Text { text: "test fixture".into(), html: None }))
        }
    }
    fn fake(exe: Option<&str>, before: u32, after: u32) -> FakeClipboard {
        fake_from(SourceApp { exe: exe.map(str::to_owned), ..Default::default() }, before, after)
    }
    fn fake_from(source: SourceApp, before: u32, after: u32) -> FakeClipboard {
        FakeClipboard { seq: [Some(before), Some(after)].into(), source, marker: Vec::new(), reads: 0, fail: false }
    }
    fn window(pid: u32, exe: &str, title: Option<&str>) -> source::WindowInfo {
        source::WindowInfo { pid, exe: Some(exe.into()), title: title.map(str::to_owned) }
    }
    fn policy() -> CapturePolicy {
        CapturePolicy { paused: false, images: true, excluded: Some(vec!["secret.exe".into()]) }
    }

    #[test]
    fn swapped_snapshot_is_discarded_and_excluded_source_never_reads_payload() {
        let mut changed = fake(Some("normal.exe"), 10, 11);
        assert!(matches!(read_consistent(&mut changed, &policy(), |_| false).unwrap(), Outcome::Skipped("snapshot_changed")));
        let mut excluded = fake(Some("SECRET.EXE"), 11, 11);
        assert!(matches!(read_consistent(&mut excluded, &policy(), |_| false).unwrap(), Outcome::Skipped("excluded_app")));
        assert_eq!(excluded.reads, 0);
        let mut valid = fake(Some("normal.exe"), 12, 12);
        assert!(matches!(read_consistent(&mut valid, &policy(), |_| false).unwrap(), Outcome::Captured { .. }));
    }

    #[test]
    fn uncertain_privacy_and_self_write_are_not_captured() {
        let mut unknown = fake(None, 12, 12);
        assert!(matches!(read_consistent(&mut unknown, &policy(), |_| false).unwrap(), Outcome::Skipped("source_unavailable")));
        assert_eq!(unknown.reads, 0);
        let mut own = fake(Some("normal.exe"), 12, 12);
        own.marker = vec![text_fingerprint("test fixture", None)];
        assert!(matches!(read_consistent(&mut own, &policy(), |_| false).unwrap(), Outcome::Skipped("self_write")));
        let mut external = fake(Some("normal.exe"), 13, 13);
        external.marker = vec![text_fingerprint("previous own content", None)];
        assert!(matches!(read_consistent(&mut external, &policy(), |_| false).unwrap(), Outcome::Captured { .. }));
        let mut broken = fake(Some("normal.exe"), 12, 12);
        broken.fail = true;
        assert!(read_consistent(&mut broken, &policy(), |_| false).is_err());
        let mut unavailable = fake(Some("normal.exe"), 12, 12);
        unavailable.seq = [None].into();
        assert!(matches!(read_consistent(&mut unavailable, &policy(), |_| false).unwrap(), Outcome::Skipped("sequence_unavailable")));
    }

    #[test]
    fn two_apps_never_share_a_title_and_an_excluded_owner_stays_blocked() {
        let secret_front = || Some(window(20, "secret.exe", Some("Vault - Secret")));
        // Allowed app copies through a title-less window while the excluded app is in front.
        let mut allowed = fake_from(source::resolve(Some(window(10, "notes.exe", None)), secret_front()), 1, 1);
        match read_consistent(&mut allowed, &policy(), |_| false).unwrap() {
            Outcome::Captured { source, .. } => {
                assert_eq!((source.exe.as_deref(), source.title, source.ownerless), (Some("notes.exe"), None, false));
            }
            Outcome::Skipped(reason) => panic!("allowed app skipped: {reason}"),
        }
        // The reverse: the excluded app owns the clipboard while the allowed app is in front.
        let owner = Some(window(20, "secret.exe", None));
        let mut excluded = fake_from(source::resolve(owner, Some(window(10, "notes.exe", Some("List - Notes")))), 2, 2);
        assert!(matches!(read_consistent(&mut excluded, &policy(), |_| false).unwrap(), Outcome::Skipped("excluded_app")));
        assert_eq!(excluded.reads, 0);
    }

    #[test]
    fn ownerless_clip_follows_the_foreground_exclusion_and_is_recorded_without_app_or_title() {
        // Excluded app in front: not recorded, and the payload is not even read.
        let mut blocked = fake_from(source::resolve(None, Some(window(20, "Secret.exe", Some("Vault - Secret")))), 1, 1);
        assert!(matches!(read_consistent(&mut blocked, &policy(), |_| false).unwrap(), Outcome::Skipped("excluded_app")));
        assert_eq!(blocked.reads, 0);
        // Allowed app in front: recorded, but never under that app's name or window title.
        let mut recorded = fake_from(source::resolve(None, Some(window(10, "notes.exe", Some("List - Notes")))), 2, 2);
        match read_consistent(&mut recorded, &policy(), |_| false).unwrap() {
            Outcome::Captured { source, .. } => assert!(source.ownerless && source.exe.is_none() && source.title.is_none()),
            Outcome::Skipped(reason) => panic!("owner-less clip skipped: {reason}"),
        }
        // Nothing identifiable in front: an exclusion list in force blocks, an empty one records.
        let unidentified = || Some(source::WindowInfo { pid: 0, exe: None, title: Some("Unknown".into()) });
        for front in [None, unidentified()] {
            let mut unknown = fake_from(source::resolve(None, front), 3, 3);
            assert!(matches!(read_consistent(&mut unknown, &policy(), |_| false).unwrap(), Outcome::Skipped("source_unavailable")));
            assert_eq!(unknown.reads, 0);
        }
        let no_exclusions = CapturePolicy { excluded: Some(Vec::new()), ..policy() };
        let mut open = fake_from(source::resolve(None, unidentified()), 4, 4);
        match read_consistent(&mut open, &no_exclusions, |_| false).unwrap() {
            Outcome::Captured { source, .. } => assert!(source.exe.is_none() && source.title.is_none()),
            Outcome::Skipped(reason) => panic!("owner-less clip skipped: {reason}"),
        }
    }

    #[test]
    fn reader_blocks_unicode_whitespace_legacy_entries_and_uwp_ownerless_foreground_without_reading_payload() {
        let unicode_policy = CapturePolicy {
            paused: false,
            images: true,
            excluded: Some(vec!["  ÜApp.EXE  ".into(), "EnpassUwp.exe".into()]),
        };
        let mut unicode_app = fake(Some("üapp.exe"), 1, 1);
        assert!(matches!(
            read_consistent(&mut unicode_app, &unicode_policy, |_| false).unwrap(),
            Outcome::Skipped("excluded_app")
        ));
        assert_eq!(unicode_app.reads, 0);

        // UWP ownerless foreground with confirmed unique CoreWindow child -> blocked as excluded_app.
        let uwp_obs = source::ForegroundObservation {
            pid: 300,
            class_name: source::UWP_FRAME_CLASS.into(),
            exe: Some(source::UWP_HOST_EXE.into()),
            children: vec![source::ChildWindowInfo { pid: 501, class_name: source::UWP_CORE_WINDOW_CLASS.into() }],
        };
        let uwp_front = source::resolve_ownerless_foreground(&uwp_obs, |pid| (pid == 501).then(|| "enpassuwp.EXE".into()));
        let mut uwp_blocked = fake_from(source::resolve(None, Some(uwp_front)), 2, 2);
        assert!(matches!(
            read_consistent(&mut uwp_blocked, &unicode_policy, |_| false).unwrap(),
            Outcome::Skipped("excluded_app")
        ));
        assert_eq!(uwp_blocked.reads, 0);

        // Ambiguous UWP host (two CoreWindow children) -> fails closed as source_unavailable.
        let ambiguous_obs = source::ForegroundObservation {
            pid: 300,
            class_name: source::UWP_FRAME_CLASS.into(),
            exe: Some(source::UWP_HOST_EXE.into()),
            children: vec![
                source::ChildWindowInfo { pid: 501, class_name: source::UWP_CORE_WINDOW_CLASS.into() },
                source::ChildWindowInfo { pid: 502, class_name: source::UWP_CORE_WINDOW_CLASS.into() },
            ],
        };
        let ambiguous_front = source::resolve_ownerless_foreground(&ambiguous_obs, |_| Some("Any.exe".into()));
        let mut uwp_ambiguous = fake_from(source::resolve(None, Some(ambiguous_front)), 3, 3);
        assert!(matches!(
            read_consistent(&mut uwp_ambiguous, &unicode_policy, |_| false).unwrap(),
            Outcome::Skipped("source_unavailable")
        ));
        assert_eq!(uwp_ambiguous.reads, 0);

        // Unavailable privacy policy (poisoned lock) -> fails closed before touching payload.
        let unavailable = CapturePolicy { paused: false, images: true, excluded: None };
        let mut allowed = fake(Some("notes.exe"), 4, 4);
        assert!(matches!(
            read_consistent(&mut allowed, &unavailable, |_| false).unwrap(),
            Outcome::Skipped("privacy_policy_unavailable")
        ));
        assert_eq!(allowed.reads, 0);
    }

    #[test]
    fn extracts_img_src() {
        let html = "Version:0.9\r\n<html><body><!--StartFragment--><IMG alt=\"x\" SRC=\"https://ex.com/a.png?w=1&amp;h=2\"><!--EndFragment-->";
        assert_eq!(img_src(html).as_deref(), Some("https://ex.com/a.png?w=1&h=2"));
        assert_eq!(img_src("<img src=https://ex.com/b.jpg>").as_deref(), Some("https://ex.com/b.jpg"));
        assert_eq!(img_src("<img src=\"data:image/png;base64,AAA\">"), None);
        assert_eq!(img_src("<p>no image</p>"), None);
    }
}
