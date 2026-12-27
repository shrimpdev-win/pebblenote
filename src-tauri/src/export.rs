//! Export / import of notes and pinned clips as a portable zip (PRD F7-4):
//!
//! ```text
//! manifest.json          notes + pinned clips (TipTap JSON, Markdown, metadata)
//! notes/001-제목.md       one Markdown file per note, images linked relatively
//! images/<hash>.png      every image referenced by an exported note or clip
//! images/<hash>.gif      optional complete animation (PNG remains a legacy fallback)
//! ```

use std::collections::{BTreeSet, HashMap};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use r2d2_sqlite::rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use zip::write::SimpleFileOptions;

use crate::blob::{BlobStore, is_valid_hash};
use crate::clipboard::classify::Kind;
use crate::db::clips::{self, NewClip};
use crate::db::notes::{self, Content, Filter, NewNote, Sort};
use crate::error::{AppError, AppResult};
use crate::i18n::{t, tf};
use crate::imaging;

const FORMAT: &str = "pebblenote-export";
const LEGACY_FORMATS: &[&str] = &["memomaster-export", "memomanager-export"];
const FORMAT_VERSION: u32 = 1;
const MAX_ENTRY_BYTES: u64 = imaging::MAX_IMAGE_BYTES as u64;
const MAX_ARCHIVE_BYTES: u64 = 512 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES: usize = 10_000;
const MAX_MANIFEST_ITEMS: usize = 10_000;
pub(crate) const MAX_DOC_BYTES: usize = 4 * 1024 * 1024;
const MAX_DOC_DEPTH: usize = 64;
const MAX_DOC_NODES: usize = 100_000;
const BLOB_URL: &str = "http://mmblob.localhost/orig/";
const BLOB_URLS: &[&str] = &[BLOB_URL, "http://mmblob.localhost/preview/", "http://mmblob.localhost/thumb/"];

fn invalid(reason: &str) -> AppError { AppError::Other(format!("invalid export: {reason}")) }

fn deserialize_bounded_vec<'de, D, T, const MAX: usize>(deserializer: D) -> Result<Vec<T>, D::Error>
where D: serde::Deserializer<'de>, T: Deserialize<'de> {
    struct Bounded<T, const MAX: usize>(std::marker::PhantomData<T>);
    impl<'de, T: Deserialize<'de>, const MAX: usize> serde::de::Visitor<'de> for Bounded<T, MAX> {
        type Value = Vec<T>;
        fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
            write!(formatter, "an array with at most {MAX} items")
        }
        fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut sequence: A) -> Result<Self::Value, A::Error> {
            if sequence.size_hint().is_some_and(|size| size > MAX) {
                return Err(serde::de::Error::custom("manifest array exceeds item limit"));
            }
            let mut values = Vec::with_capacity(sequence.size_hint().unwrap_or(0).min(MAX));
            while values.len() < MAX {
                match sequence.next_element()? {
                    Some(value) => values.push(value),
                    None => return Ok(values),
                }
            }
            // Do not allocate a MAX+1th note/clip/image merely to reject the array.
            if sequence.next_element::<serde::de::IgnoredAny>()?.is_some() {
                return Err(serde::de::Error::custom("manifest array exceeds item limit"));
            }
            Ok(values)
        }
    }
    deserializer.deserialize_seq(Bounded::<T, MAX>(std::marker::PhantomData))
}

fn deserialize_manifest_items<'de, D, T>(deserializer: D) -> Result<Vec<T>, D::Error>
where D: serde::Deserializer<'de>, T: Deserialize<'de> {
    deserialize_bounded_vec::<D, T, MAX_MANIFEST_ITEMS>(deserializer)
}

fn deserialize_image_references<'de, D>(deserializer: D) -> Result<Vec<String>, D::Error>
where D: serde::Deserializer<'de> {
    // Reject malformed/empty hashes while parsing: millions of tiny strings otherwise
    // have disproportionate Vec/String overhead even in a 50 MiB manifest.
    struct ImageReference(String);
    impl<'de> Deserialize<'de> for ImageReference {
        fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
            let hash = String::deserialize(deserializer)?;
            if !is_valid_hash(&hash) { return Err(serde::de::Error::custom("invalid image reference")); }
            Ok(Self(hash))
        }
    }
    deserialize_bounded_vec::<D, ImageReference, 4096>(deserializer)
        .map(|references| references.into_iter().map(|reference| reference.0).collect())
}

fn deserialize_background_choices<'de, D>(deserializer: D) -> Result<Vec<String>, D::Error>
where D: serde::Deserializer<'de> {
    let choices = deserialize_bounded_vec::<D, String, { notes::MAX_BG_CHOICES }>(deserializer)?;
    notes::validate_background_choices(&choices).map_err(serde::de::Error::custom)
}

/// The serialized form can be larger than SQL UTF-8 totals because JSON escapes text.
/// Stop during serialization rather than allocating an arbitrarily large intermediate Vec.
struct LimitedWriter { bytes: Vec<u8>, limit: usize }
impl Write for LimitedWriter {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if bytes.len() > self.limit.saturating_sub(self.bytes.len()) {
            return Err(std::io::Error::other("manifest exceeds serialized byte limit"));
        }
        self.bytes.extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> { Ok(()) }
}

fn serialize_manifest(manifest: &Manifest) -> AppResult<Vec<u8>> {
    let mut writer = LimitedWriter { bytes: Vec::new(), limit: MAX_ENTRY_BYTES as usize };
    serde_json::to_writer_pretty(&mut writer, manifest)?;
    Ok(writer.bytes)
}

/// Bound source rows and UTF-8 data before notes::list allocates full bodies/references.
fn preflight_export(conn: &Connection) -> AppResult<()> {
    preflight_export_limits(conn, MAX_MANIFEST_ITEMS as i64, MAX_ENTRY_BYTES as i64)
}

fn preflight_export_limits(conn: &Connection, max_items: i64, max_bytes: i64) -> AppResult<()> {
    let (items, bytes): (i64, i64) = conn.query_row(
        "SELECT
          (SELECT count(*) FROM notes WHERE deleted_at IS NULL) +
          (SELECT count(*) FROM clips WHERE pinned = 1),
          (SELECT coalesce(sum(length(CAST(doc AS BLOB)) + length(CAST(content_text AS BLOB)) +
             length(CAST(content_md AS BLOB)) + length(CAST(title AS BLOB)) + length(CAST(color AS BLOB)) +
             coalesce(length(CAST(bg_hash AS BLOB)), 0) + length(CAST(bg_choices AS BLOB))), 0) FROM notes WHERE deleted_at IS NULL) +
          (SELECT coalesce(sum(length(CAST(kind AS BLOB)) + coalesce(length(CAST(text AS BLOB)), 0) +
             coalesce(length(CAST(html AS BLOB)), 0) + coalesce(length(CAST(blob_hash AS BLOB)), 0)), 0)
             FROM clips WHERE pinned = 1) +
          (SELECT coalesce(sum(length(CAST(b.blob_hash AS BLOB))), 0) FROM note_blobs b
             JOIN notes n ON n.id = b.note_id WHERE n.deleted_at IS NULL)",
        [], |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if items > max_items || bytes > max_bytes {
        return Err(invalid("export source exceeds 10,000 items / 50 MiB UTF-8 data"));
    }
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DocNodeKind {
    Doc,
    Paragraph,
    Heading,
    Text,
    Blockquote,
    CodeBlock,
    BulletList,
    OrderedList,
    ListItem,
    TaskList,
    TaskItem,
    HardBreak,
    HorizontalRule,
    Image,
}

impl DocNodeKind {
    fn parse(kind: &str) -> Option<Self> {
        match kind {
            "doc" => Some(Self::Doc),
            "paragraph" => Some(Self::Paragraph),
            "heading" => Some(Self::Heading),
            "text" => Some(Self::Text),
            "blockquote" => Some(Self::Blockquote),
            "codeBlock" => Some(Self::CodeBlock),
            "bulletList" => Some(Self::BulletList),
            "orderedList" => Some(Self::OrderedList),
            "listItem" => Some(Self::ListItem),
            "taskList" => Some(Self::TaskList),
            "taskItem" => Some(Self::TaskItem),
            "hardBreak" => Some(Self::HardBreak),
            "horizontalRule" => Some(Self::HorizontalRule),
            "image" => Some(Self::Image),
            _ => None,
        }
    }

    fn is_block(self) -> bool {
        matches!(
            self,
            Self::Paragraph
                | Self::Heading
                | Self::Blockquote
                | Self::CodeBlock
                | Self::BulletList
                | Self::OrderedList
                | Self::TaskList
                | Self::HorizontalRule
                | Self::Image
        )
    }

    fn is_leaf(self) -> bool {
        matches!(self, Self::Text | Self::Image | Self::HardBreak | Self::HorizontalRule)
    }

    fn requires_content(self) -> bool {
        matches!(
            self,
            Self::Doc
                | Self::Blockquote
                | Self::BulletList
                | Self::OrderedList
                | Self::TaskList
                | Self::ListItem
                | Self::TaskItem
        )
    }

    fn allows_child(self, index: usize, child: Self) -> bool {
        match self {
            Self::Doc | Self::Blockquote => child.is_block(),
            Self::Paragraph | Self::Heading => matches!(child, Self::Text | Self::HardBreak),
            Self::CodeBlock => child == Self::Text,
            Self::BulletList | Self::OrderedList => child == Self::ListItem,
            Self::TaskList => child == Self::TaskItem,
            Self::ListItem | Self::TaskItem => {
                if index == 0 {
                    child == Self::Paragraph
                } else {
                    child.is_block()
                }
            }
            _ => false,
        }
    }
}

fn is_supported_mark(mark: &str) -> bool {
    matches!(
        mark,
        "bold" | "italic" | "strike" | "code" | "underline" | "link" | "textStyle" | "highlight"
    )
}

#[derive(Default)]
struct DocScanState {
    count: usize,
    images: BTreeSet<String>,
    duplicate_content: bool,
}

enum RawKind {
    Valid(DocNodeKind),
    Unsupported,
    NotString,
}

struct StrOrInvalid;
impl<'de> serde::de::DeserializeSeed<'de> for StrOrInvalid {
    type Value = Option<String>;
    fn deserialize<D: serde::Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = Option<String>;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { f.write_str("any JSON value") }
            fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<Self::Value, E> { Ok(Some(v.to_owned())) }
            fn visit_string<E: serde::de::Error>(self, v: String) -> Result<Self::Value, E> { Ok(Some(v)) }
            fn visit_bool<E: serde::de::Error>(self, _: bool) -> Result<Self::Value, E> { Ok(None) }
            fn visit_i64<E: serde::de::Error>(self, _: i64) -> Result<Self::Value, E> { Ok(None) }
            fn visit_u64<E: serde::de::Error>(self, _: u64) -> Result<Self::Value, E> { Ok(None) }
            fn visit_f64<E: serde::de::Error>(self, _: f64) -> Result<Self::Value, E> { Ok(None) }
            fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> { Ok(None) }
            fn visit_none<E: serde::de::Error>(self) -> Result<Self::Value, E> { Ok(None) }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
                Ok(None)
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<serde::de::IgnoredAny, serde::de::IgnoredAny>()?.is_some() {}
                Ok(None)
            }
        }
        deserializer.deserialize_any(V)
    }
}

struct RawKindSeed;
impl<'de> serde::de::DeserializeSeed<'de> for RawKindSeed {
    type Value = RawKind;
    fn deserialize<D: serde::Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = RawKind;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { f.write_str("node type") }
            fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(DocNodeKind::parse(v).map_or(RawKind::Unsupported, RawKind::Valid))
            }
            fn visit_bool<E: serde::de::Error>(self, _: bool) -> Result<Self::Value, E> { Ok(RawKind::NotString) }
            fn visit_i64<E: serde::de::Error>(self, _: i64) -> Result<Self::Value, E> { Ok(RawKind::NotString) }
            fn visit_u64<E: serde::de::Error>(self, _: u64) -> Result<Self::Value, E> { Ok(RawKind::NotString) }
            fn visit_f64<E: serde::de::Error>(self, _: f64) -> Result<Self::Value, E> { Ok(RawKind::NotString) }
            fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> { Ok(RawKind::NotString) }
            fn visit_none<E: serde::de::Error>(self) -> Result<Self::Value, E> { Ok(RawKind::NotString) }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
                Ok(RawKind::NotString)
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<serde::de::IgnoredAny, serde::de::IgnoredAny>()?.is_some() {}
                Ok(RawKind::NotString)
            }
        }
        deserializer.deserialize_any(V)
    }
}

struct NonEmptyTextSeed;
impl<'de> serde::de::DeserializeSeed<'de> for NonEmptyTextSeed {
    type Value = bool;
    fn deserialize<D: serde::Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = bool;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { f.write_str("text value") }
            fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<Self::Value, E> { Ok(!v.is_empty()) }
            fn visit_bool<E: serde::de::Error>(self, _: bool) -> Result<Self::Value, E> { Ok(false) }
            fn visit_i64<E: serde::de::Error>(self, _: i64) -> Result<Self::Value, E> { Ok(false) }
            fn visit_u64<E: serde::de::Error>(self, _: u64) -> Result<Self::Value, E> { Ok(false) }
            fn visit_f64<E: serde::de::Error>(self, _: f64) -> Result<Self::Value, E> { Ok(false) }
            fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> { Ok(false) }
            fn visit_none<E: serde::de::Error>(self) -> Result<Self::Value, E> { Ok(false) }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
                Ok(false)
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<serde::de::IgnoredAny, serde::de::IgnoredAny>()?.is_some() {}
                Ok(false)
            }
        }
        deserializer.deserialize_any(V)
    }
}

struct AttrsSeed;
impl<'de> serde::de::DeserializeSeed<'de> for AttrsSeed {
    type Value = Option<String>;
    fn deserialize<D: serde::Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = Option<String>;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { f.write_str("node attributes object") }
            fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut src = None;
                while let Some(key) = map.next_key::<std::borrow::Cow<'de, str>>()? {
                    if key == "src" {
                        src = map.next_value_seed(StrOrInvalid)?;
                    } else {
                        map.next_value::<serde::de::IgnoredAny>()?;
                    }
                }
                Ok(src)
            }
        }
        deserializer.deserialize_map(V)
    }
}

struct MarkSeed;
impl<'de> serde::de::DeserializeSeed<'de> for MarkSeed {
    type Value = ();
    fn deserialize<D: serde::Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = ();
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { f.write_str("mark object") }
            fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut valid_mark: Option<bool> = None;
                while let Some(key) = map.next_key::<std::borrow::Cow<'de, str>>()? {
                    if key == "type" {
                        valid_mark = map.next_value_seed(MarkTypeSeed)?;
                    } else {
                        map.next_value::<serde::de::IgnoredAny>()?;
                    }
                }
                match valid_mark {
                    Some(true) => Ok(()),
                    Some(false) => Err(serde::de::Error::custom("unsupported mark")),
                    None => Err(serde::de::Error::custom("mark type")),
                }
            }
        }
        deserializer.deserialize_map(V)
    }
}

struct MarkTypeSeed;
impl<'de> serde::de::DeserializeSeed<'de> for MarkTypeSeed {
    type Value = Option<bool>;
    fn deserialize<D: serde::Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = Option<bool>;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { f.write_str("mark type string") }
            fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<Self::Value, E> { Ok(Some(is_supported_mark(v))) }
            fn visit_bool<E: serde::de::Error>(self, _: bool) -> Result<Self::Value, E> { Ok(None) }
            fn visit_i64<E: serde::de::Error>(self, _: i64) -> Result<Self::Value, E> { Ok(None) }
            fn visit_u64<E: serde::de::Error>(self, _: u64) -> Result<Self::Value, E> { Ok(None) }
            fn visit_f64<E: serde::de::Error>(self, _: f64) -> Result<Self::Value, E> { Ok(None) }
            fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> { Ok(None) }
            fn visit_none<E: serde::de::Error>(self) -> Result<Self::Value, E> { Ok(None) }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
                Ok(None)
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<serde::de::IgnoredAny, serde::de::IgnoredAny>()?.is_some() {}
                Ok(None)
            }
        }
        deserializer.deserialize_any(V)
    }
}

struct MarksSeed;
impl<'de> serde::de::DeserializeSeed<'de> for MarksSeed {
    type Value = ();
    fn deserialize<D: serde::Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = ();
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { f.write_str("marks array") }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element_seed(MarkSeed)?.is_some() {}
                Ok(())
            }
        }
        deserializer.deserialize_seq(V)
    }
}

struct ChildrenSeed<'a> {
    state: &'a mut DocScanState,
    depth: usize,
    known_parent: Option<DocNodeKind>,
}

enum ScannedChildren {
    Checked { count: usize },
    Deferred(Vec<DocNodeKind>),
}

impl<'de> serde::de::DeserializeSeed<'de> for ChildrenSeed<'_> {
    type Value = ScannedChildren;
    fn deserialize<D: serde::Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        struct V<'a> { state: &'a mut DocScanState, depth: usize, known_parent: Option<DocNodeKind> }
        impl<'de> serde::de::Visitor<'de> for V<'_> {
            type Value = ScannedChildren;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { f.write_str("node content array") }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                if let Some(parent) = self.known_parent {
                    let mut count = 0usize;
                    while let Some(child_kind) = seq.next_element_seed(NodeSeed { state: self.state, depth: self.depth })? {
                        if parent.is_leaf() {
                            return Err(serde::de::Error::custom("leaf node content"));
                        }
                        if !parent.allows_child(count, child_kind) {
                            return Err(serde::de::Error::custom("document parent/child structure"));
                        }
                        count += 1;
                    }
                    Ok(ScannedChildren::Checked { count })
                } else {
                    let mut kinds = Vec::new();
                    while let Some(child_kind) = seq.next_element_seed(NodeSeed { state: self.state, depth: self.depth })? {
                        kinds.push(child_kind);
                    }
                    Ok(ScannedChildren::Deferred(kinds))
                }
            }
        }
        deserializer.deserialize_seq(V { state: self.state, depth: self.depth, known_parent: self.known_parent })
    }
}

struct NodeSeed<'a> {
    state: &'a mut DocScanState,
    depth: usize,
}

impl<'de> serde::de::DeserializeSeed<'de> for NodeSeed<'_> {
    type Value = DocNodeKind;
    fn deserialize<D: serde::Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        struct V<'a> { state: &'a mut DocScanState, depth: usize }
        impl<'de> serde::de::Visitor<'de> for V<'_> {
            type Value = DocNodeKind;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { f.write_str("document node object") }
            fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                self.state.count += 1;
                if self.depth > MAX_DOC_DEPTH || self.state.count > MAX_DOC_NODES {
                    return Err(serde::de::Error::custom("document nesting or node budget"));
                }
                let mut kind: Option<RawKind> = None;
                let mut kind_changed_after_content = false;
                let mut has_nonempty_text = false;
                let mut image_src: Option<String> = None;
                let mut children: Option<ScannedChildren> = None;
                while let Some(key) = map.next_key::<std::borrow::Cow<'de, str>>()? {
                    match key.as_ref() {
                        "type" => {
                            let parsed = map.next_value_seed(RawKindSeed)?;
                            if children.is_some() {
                                kind_changed_after_content = true;
                            }
                            kind = Some(parsed);
                        }
                        "text" => {
                            has_nonempty_text = map.next_value_seed(NonEmptyTextSeed)?;
                        }
                        "attrs" => {
                            image_src = map.next_value_seed(AttrsSeed)?;
                        }
                        "content" => {
                            if children.is_some() {
                                // Duplicate `content` key in a single object: fall back to DOM semantics (last-wins).
                                self.state.duplicate_content = true;
                                map.next_value::<serde::de::IgnoredAny>()?;
                            } else {
                                let known_parent = match kind {
                                    Some(RawKind::Valid(k)) => Some(k),
                                    _ => None,
                                };
                                children = Some(map.next_value_seed(ChildrenSeed {
                                    state: self.state,
                                    depth: self.depth + 1,
                                    known_parent,
                                })?);
                            }
                        }
                        "marks" => {
                            map.next_value_seed(MarksSeed)?;
                        }
                        _ => {
                            map.next_value::<serde::de::IgnoredAny>()?;
                        }
                    }
                }
                if self.state.duplicate_content {
                    return Ok(DocNodeKind::Doc);
                }
                let node_kind = match kind {
                    Some(RawKind::Valid(k)) => k,
                    Some(RawKind::Unsupported) => return Err(serde::de::Error::custom("unsupported document node")),
                    Some(RawKind::NotString) | None => return Err(serde::de::Error::custom("document node")),
                };
                if self.depth == 0 {
                    if node_kind != DocNodeKind::Doc {
                        return Err(serde::de::Error::custom("document root"));
                    }
                } else if node_kind == DocNodeKind::Doc {
                    return Err(serde::de::Error::custom("nested document root"));
                }
                if node_kind == DocNodeKind::Text && !has_nonempty_text {
                    return Err(serde::de::Error::custom("text node"));
                }
                if node_kind == DocNodeKind::Image {
                    let src = image_src.as_deref().ok_or_else(|| serde::de::Error::custom("image source"))?;
                    let hash = blob_hash_of(src).ok_or_else(|| serde::de::Error::custom("non-local image source"))?;
                    self.state.images.insert(hash.to_string());
                }
                if kind_changed_after_content
                    && let Some(ScannedChildren::Checked { .. }) = &children
                {
                    // Rare duplicate `type` after `content` was already checked against an earlier `type`.
                    self.state.duplicate_content = true;
                    return Ok(node_kind);
                }
                let child_count = match children {
                    None => 0,
                    Some(ScannedChildren::Checked { count }) => count,
                    Some(ScannedChildren::Deferred(kinds)) => {
                        if node_kind.is_leaf() && !kinds.is_empty() {
                            return Err(serde::de::Error::custom("leaf node content"));
                        }
                        for (index, child_kind) in kinds.iter().copied().enumerate() {
                            if !node_kind.allows_child(index, child_kind) {
                                return Err(serde::de::Error::custom("document parent/child structure"));
                            }
                        }
                        kinds.len()
                    }
                };
                if node_kind.requires_content() && child_count == 0 {
                    return Err(serde::de::Error::custom("empty structural node"));
                }
                Ok(node_kind)
            }
        }
        deserializer.deserialize_map(V { state: self.state, depth: self.depth })
    }
}

/// Reference DOM-based validator used as an exact last-wins fallback only when an input
/// contains duplicate JSON keys (`content` or `type` after `content`), and as a test oracle.
fn document_images_dom(doc: &str) -> AppResult<BTreeSet<String>> {
    if doc.len() > MAX_DOC_BYTES { return Err(invalid("document exceeds 4 MiB")); }
    let value: serde_json::Value = serde_json::from_str(doc)?;
    if value.get("type").and_then(|v| v.as_str()) != Some("doc") { return Err(invalid("document root")); }
    let mut images = BTreeSet::new();
    let mut pending = vec![(&value, 0)];
    let mut count = 0;
    while let Some((node, depth)) = pending.pop() {
        count += 1;
        if depth > MAX_DOC_DEPTH || count > MAX_DOC_NODES { return Err(invalid("document nesting or node budget")); }
        let kind = node.get("type").and_then(|v| v.as_str()).ok_or_else(|| invalid("document node"))?;
        let Some(node_kind) = DocNodeKind::parse(kind) else { return Err(invalid("unsupported document node")); };
        if node_kind == DocNodeKind::Doc && depth != 0 { return Err(invalid("nested document root")); }
        if node_kind == DocNodeKind::Text && !node.get("text").and_then(|v| v.as_str()).is_some_and(|s| !s.is_empty()) { return Err(invalid("text node")); }
        if node.get("attrs").is_some_and(|v| !v.is_object()) { return Err(invalid("node attributes")); }
        if node_kind == DocNodeKind::Image {
            let src = node.get("attrs").and_then(|v| v.get("src")).and_then(|v| v.as_str()).ok_or_else(|| invalid("image source"))?;
            images.insert(blob_hash_of(src).ok_or_else(|| invalid("non-local image source"))?.to_string());
        }
        if let Some(content) = node.get("content") {
            let children = content.as_array().ok_or_else(|| invalid("node content"))?;
            if node_kind.is_leaf() && !children.is_empty() { return Err(invalid("leaf node content")); }
            for (index, child) in children.iter().enumerate() {
                let child_kind = child.get("type").and_then(|v| v.as_str()).ok_or_else(|| invalid("child node"))?;
                let Some(parsed_child) = DocNodeKind::parse(child_kind) else { return Err(invalid("unsupported document node")); };
                if !node_kind.allows_child(index, parsed_child) { return Err(invalid("document parent/child structure")); }
                pending.push((child, depth + 1));
            }
        }
        if node_kind.requires_content()
            && node.get("content").and_then(|v| v.as_array()).is_none_or(|v| v.is_empty()) {
            return Err(invalid("empty structural node"));
        }
        if let Some(marks) = node.get("marks") {
            for mark in marks.as_array().ok_or_else(|| invalid("node marks"))? {
                let mark = mark.get("type").and_then(|v| v.as_str()).ok_or_else(|| invalid("mark type"))?;
                if !is_supported_mark(mark) { return Err(invalid("unsupported mark")); }
            }
        }
    }
    Ok(images)
}

/// Validates a TipTap document JSON and extracts its local image blob hashes in a single
/// streaming pass without building a `serde_json::Value` DOM tree.
pub(crate) fn document_images(doc: &str) -> AppResult<BTreeSet<String>> {
    if doc.len() > MAX_DOC_BYTES { return Err(invalid("document exceeds 4 MiB")); }
    let mut state = DocScanState::default();
    let mut deserializer = serde_json::Deserializer::from_str(doc);
    let result = serde::de::DeserializeSeed::deserialize(
        NodeSeed { state: &mut state, depth: 0 },
        &mut deserializer,
    );
    match result {
        Ok(_) => {
            deserializer.end()?;
            if state.duplicate_content {
                return document_images_dom(doc);
            }
            Ok(state.images)
        }
        Err(err) => {
            if state.duplicate_content {
                return document_images_dom(doc);
            }
            Err(AppError::Json(err))
        }
    }
}

/// Normalize the historical empty-object placeholder, then validate before any file/DB writes.
fn validate_manifest(manifest: &mut Manifest) -> AppResult<BTreeSet<String>> {
    if (manifest.format != FORMAT && !LEGACY_FORMATS.contains(&manifest.format.as_str())) || manifest.version != FORMAT_VERSION {
        return Err(AppError::Other(t("err.unsupportedExport")));
    }
    if manifest.notes.len().saturating_add(manifest.clips.len()) > MAX_MANIFEST_ITEMS { return Err(invalid("too many notes/clips")); }
    let mut referenced = BTreeSet::new();
    for note in &mut manifest.notes {
        validate_note(note, &mut referenced)?;
    }
    for clip in &manifest.clips {
        if parse_kind(&clip.kind).is_none() { return Err(invalid("clip kind")); }
        if clip.text.as_ref().is_some_and(|s| s.len() > 15 * 1024 * 1024)
            || clip.html.as_ref().is_some_and(|s| s.len() > 2 * 1024 * 1024) { return Err(invalid("clip text/HTML budget")); }
        if let Some(hash) = &clip.blob_hash {
            if !is_valid_hash(hash) { return Err(invalid("clip image hash")); }
            referenced.insert(hash.clone());
        }
    }
    if manifest.animations.len() > MAX_MANIFEST_ITEMS
        || manifest.animations.iter().any(|hash| !is_valid_hash(hash) || !referenced.contains(hash))
        || manifest.animations.iter().collect::<BTreeSet<_>>().len() != manifest.animations.len() {
        return Err(invalid("animation references"));
    }
    Ok(referenced)
}

/// One note of an export or import manifest; adds its images to `referenced`.
fn validate_note(note: &mut ExportNote, referenced: &mut BTreeSet<String>) -> AppResult<()> {
    notes::validate_opacity(i64::from(note.bg_opacity))?;
    if note.doc.trim() == "{}" {
        let paragraphs: Vec<_> = note.content_text.lines().map(|line| {
            if line.is_empty() { serde_json::json!({ "type": "paragraph" }) }
            else { serde_json::json!({ "type": "paragraph", "content": [{ "type": "text", "text": line }] }) }
        }).collect();
        note.doc = if paragraphs.is_empty() { notes::EMPTY_DOC.to_string() }
            else { serde_json::json!({ "type": "doc", "content": paragraphs }).to_string() };
    }
    let doc_images = document_images(&note.doc)?;
    if note.content_text.len() > MAX_DOC_BYTES || note.content_md.len() > MAX_DOC_BYTES || note.title.len() > MAX_DOC_BYTES {
        return Err(invalid("note text exceeds budget"));
    }
    if note.images.len() > 4096 || note.images.iter().any(|h| !is_valid_hash(h)) { return Err(invalid("image references exceed budget or contain an invalid hash")); }
    let listed: BTreeSet<_> = note.images.iter().cloned().collect();
    if doc_images != listed { return Err(invalid("document/image list mismatch")); }
    referenced.extend(listed);
    for prefix in BLOB_URLS {
        let marker = format!("]({prefix}");
        for image in note.content_md.split("![").skip(1) {
            let Some(at) = image.lines().next().unwrap_or_default().find(&marker) else { continue };
            let tail = &image[at + marker.len()..];
            let hash = tail.split(')').next().unwrap_or_default();
            if is_valid_hash(hash) && !doc_images.contains(hash) { return Err(invalid("Markdown/document image mismatch")); }
        }
    }
    if let Some(bg) = &note.background {
        if !is_valid_hash(&bg.hash) { return Err(invalid("background hash")); }
        referenced.insert(bg.hash.clone());
        if note.background_choices.is_empty() { note.background_choices.push(bg.hash.clone()); }
        if !note.background_choices.contains(&bg.hash) { return Err(invalid("selected background outside choices")); }
    } else if !note.background_choices.is_empty() {
        return Err(invalid("background choices without selected background"));
    }
    note.background_choices = notes::validate_background_choices(&note.background_choices)?;
    referenced.extend(note.background_choices.iter().cloned());
    Ok(())
}

fn check_archive_budget(entries: usize, bytes: u64) -> AppResult<()> {
    if entries > MAX_ARCHIVE_ENTRIES || bytes > MAX_ARCHIVE_BYTES { return Err(invalid("archive exceeds 10,000 entries / 512 MiB")); }
    Ok(())
}

fn validate_archive(zip: &mut zip::ZipArchive<std::fs::File>) -> AppResult<()> {
    let mut bytes = 0u64;
    let mut names = BTreeSet::new();
    let entry_count = zip.len();
    check_archive_budget(entry_count, 0)?;
    for i in 0..entry_count {
        let entry = zip.by_index(i).map_err(zip_err)?;
        if entry.size() > MAX_ENTRY_BYTES { return Err(invalid("archive entry exceeds 50 MiB")); }
        bytes = bytes.checked_add(entry.size()).ok_or_else(|| invalid("archive size overflow"))?;
        if !names.insert(entry.name().map_err(zip_err)?.to_string()) { return Err(invalid("duplicate archive entry")); }
        check_archive_budget(entry_count, bytes)?;
    }
    Ok(())
}

/// Bound central-directory allocation before ZipArchive builds its in-memory index. Our
/// supported 512 MiB / 10,000-entry archives never need ZIP64 or split-volume containers.
fn open_archive(source: &Path) -> AppResult<zip::ZipArchive<std::fs::File>> {
    let mut file = std::fs::File::open(source)?;
    let len = file.metadata()?.len();
    if len > MAX_ARCHIVE_BYTES + 16 * 1024 * 1024 { return Err(invalid("archive file too large")); }
    let tail_len = len.min(65_557) as usize;
    file.seek(SeekFrom::End(-(tail_len as i64)))?;
    let mut tail = vec![0; tail_len];
    file.read_exact(&mut tail)?;
    let eocd = (0..tail.len().saturating_sub(21)).rev().find(|&at| {
        tail.get(at..at + 4) == Some(&[0x50, 0x4b, 0x05, 0x06][..])
            && at + 22 + u16::from_le_bytes([tail[at + 20], tail[at + 21]]) as usize == tail.len()
    }).ok_or_else(|| invalid("zip directory missing"))?;
    let u16_at = |offset| u16::from_le_bytes([tail[eocd + offset], tail[eocd + offset + 1]]);
    if eocd >= 20 && tail[eocd - 20..eocd - 16] == [0x50, 0x4b, 0x06, 0x07] {
        return Err(invalid("ZIP64 exceeds supported archive contract"));
    }
    if u16_at(4) != 0 || u16_at(6) != 0 || u16_at(8) != u16_at(10) { return Err(invalid("split archive unsupported")); }
    check_archive_budget(u16_at(10) as usize, 0)?;
    file.seek(SeekFrom::Start(0))?;
    let mut zip = zip::ZipArchive::new(file).map_err(zip_err)?;
    validate_archive(&mut zip)?;
    Ok(zip)
}

/// Files newly published by an import are rolled back on any DB failure; pre-existing files
/// are never removed. A process crash can leave only unreferenced content-addressed GC files.
#[derive(Default)]
struct PublishedFiles { paths: Vec<PathBuf>, committed: bool }
impl PublishedFiles {
    fn publish(&mut self, source: &Path, target: &Path) -> AppResult<()> {
        if target.exists() { return Ok(()); }
        let parent = target.parent().ok_or_else(|| invalid("image target"))?;
        std::fs::create_dir_all(parent)?;
        let mut file = tempfile::NamedTempFile::new_in(parent)?;
        std::io::copy(&mut std::fs::File::open(source)?, &mut file)?;
        file.as_file().sync_all()?;
        file.persist_noclobber(target).map_err(|e| e.error)?;
        self.paths.push(target.to_path_buf());
        Ok(())
    }
}
impl Drop for PublishedFiles {
    fn drop(&mut self) {
        if !self.committed { for path in &self.paths { let _ = std::fs::remove_file(path); } }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    format: String,
    version: u32,
    app_version: String,
    exported_at: i64,
    #[serde(deserialize_with = "deserialize_manifest_items")]
    notes: Vec<ExportNote>,
    #[serde(deserialize_with = "deserialize_manifest_items")]
    clips: Vec<ExportClip>,
    /// New readers require these GIF sidecars. Older readers ignore this optional field
    /// and import the co-located PNG first frames without changing the v1 format.
    #[serde(default, skip_serializing_if = "Vec::is_empty", deserialize_with = "deserialize_manifest_items")]
    animations: Vec<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportNote {
    title: String,
    color: String,
    doc: String,
    content_text: String,
    content_md: String,
    created_at: i64,
    updated_at: i64,
    #[serde(deserialize_with = "deserialize_image_references")]
    images: Vec<String>,
    /// Added after format version 1 shipped; optional, so older archives still import and
    /// older apps simply ignore it (unknown fields are allowed), hence no version bump.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    background: Option<notes::Background>,
    #[serde(default, skip_serializing_if = "Vec::is_empty", deserialize_with = "deserialize_background_choices")]
    background_choices: Vec<String>,
    #[serde(default)]
    bg_transparent: bool,
    /// Paper/background-color opacity, independent of image clarity; legacy archives default to 100.
    /// Preserve this value even when the legacy transparency override is enabled.
    #[serde(default = "default_bg_opacity")]
    bg_opacity: u8,
    /// Excluded from bulk appearance changes. Optional like the fields above.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    bg_locked: bool,
    /// Read-only until unlocked in the note window. Optional like the fields above.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    edit_locked: bool,
}

fn default_bg_opacity() -> u8 { 100 }

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportClip {
    kind: String,
    text: Option<String>,
    /// CF_HTML fragment (rich paste). Optional for the same reason as `ExportNote::background`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    html: Option<String>,
    blob_hash: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    created_at: i64,
    last_used_at: i64,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub notes: usize,
    pub clips: usize,
    pub images: usize,
    /// Export: referenced originals absent from the local store. Import: referenced
    /// originals absent from both archive and local store (their references are removed).
    #[serde(default)]
    pub missing_images: usize,
    /// Export only: notes left out because they exceed the document limits.
    #[serde(default)]
    pub skipped_notes: usize,
}

fn zip_err(e: zip::result::ZipError) -> AppError {
    AppError::Other(format!("zip: {e}"))
}

/// File-name-safe slug of a note title for `notes/NNN-<slug>.md`.
fn slug(title: &str) -> String {
    let s: String = title
        .chars()
        .map(|c| if c.is_control() || r#"<>:"/\|?*"#.contains(c) { '_' } else { c })
        .take(40)
        .collect();
    let s = s.trim().trim_end_matches('.').to_string();
    if s.is_empty() { t("misc.noteFile") } else { s }
}

fn pinned_clips(conn: &Connection) -> AppResult<Vec<ExportClip>> {
    let mut stmt = conn.prepare(
        "SELECT kind, text, blob_hash, width, height, created_at, last_used_at, html FROM clips WHERE pinned = 1 ORDER BY last_used_at",
    )?;
    let rows = stmt
        .query_map([], |r| {
            Ok(ExportClip {
                kind: r.get(0)?,
                text: r.get(1)?,
                blob_hash: r.get(2)?,
                width: r.get(3)?,
                height: r.get(4)?,
                created_at: r.get(5)?,
                last_used_at: r.get(6)?,
                html: r.get(7)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Acquire storage before checking out a connection, matching editor save and GC.
/// Accepting the pool prevents callers from exhausting it while waiting for storage.
pub fn export(pool: &crate::db::Pool, store: &BlobStore, target: &Path, app_version: &str, now: i64) -> AppResult<Summary> {
    let storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    export_locked(&storage, &*pool.get()?, store, target, app_version, now)
}

fn export_locked(_storage: &std::sync::MutexGuard<'_, ()>, conn: &Connection, store: &BlobStore, target: &Path, app_version: &str, now: i64) -> AppResult<Summary> {
    let snapshot = conn.unchecked_transaction()?;
    preflight_export(&snapshot)?;
    let notes: Vec<ExportNote> = notes::list(&snapshot, Filter::All, None, Sort::Created)?
        .into_iter()
        .rev()
        .map(|n| ExportNote {
            background: n.background(),
            background_choices: n.bg_choices,
            bg_transparent: n.bg_transparent,
            bg_opacity: n.bg_opacity,
            bg_locked: n.bg_locked,
            edit_locked: n.edit_locked,
            title: n.title,
            color: n.color,
            doc: n.doc,
            content_text: n.content_text,
            content_md: n.content_md,
            created_at: n.created_at,
            updated_at: n.updated_at,
            images: n.images,
        })
        .collect();
    // One note past the document limits (written by an older version) must not block the
    // whole backup: leave it out and report it (PRD-0.2 A-02).
    let mut skipped_notes = 0;
    let notes: Vec<ExportNote> = notes.into_iter().filter_map(|mut note| {
        match validate_note(&mut note, &mut BTreeSet::new()) {
            Ok(()) => Some(note),
            Err(e) => {
                log::warn!("export skips a note created at {}: {e}", note.created_at);
                skipped_notes += 1;
                None
            }
        }
    }).collect();
    let clips = pinned_clips(&snapshot)?;
    let mut manifest = Manifest { format: FORMAT.into(), version: FORMAT_VERSION, app_version: app_version.into(), exported_at: now, notes, clips, animations: Vec::new() };
    let referenced = validate_manifest(&mut manifest)?;
    let mut images = BTreeSet::new();
    let mut animations = BTreeSet::new();
    for hash in &referenced {
        for (path, gif) in [(store.original(hash), false), (store.gif(hash), true)] {
            match std::fs::metadata(path) {
                Ok(meta) if meta.is_file() && meta.len() <= MAX_ENTRY_BYTES => {
                    images.insert(hash.clone());
                    if gif { animations.insert(hash.clone()); }
                }
                Ok(_) => return Err(invalid("image file exceeds budget or is not a file")),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {},
                Err(e) => return Err(e.into()),
            }
        }
    }
    manifest.animations = animations.iter().cloned().collect();
    let manifest_bytes = serialize_manifest(&manifest)?;
    let entries = manifest.notes.len() + images.len() + animations.len() + 1;
    let mut total_bytes = manifest_bytes.len() as u64;
    check_archive_budget(entries, total_bytes)?;
    let parent = target.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or_else(|| Path::new("."));
    let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
    let mut zip = zip::ZipWriter::new(temporary.as_file_mut());
    let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    let stored = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);

    for (i, n) in manifest.notes.iter().enumerate() {
        let title = if n.title.is_empty() { n.content_text.lines().next().unwrap_or_default() } else { &n.title };
        // Notes not edited since Markdown support was added only have plain text.
        let source = if n.content_md.is_empty() { &n.content_text } else { &n.content_md };
        let mut md = source.to_string();
        for prefix in BLOB_URLS { md = md.replace(prefix, "../images/"); }
        for hash in &n.images {
            let extension = if animations.contains(hash) { "gif" } else { "png" };
            md = md.replace(&format!("../images/{hash})"), &format!("../images/{hash}.{extension})"));
        }
        if !n.title.is_empty() {
            md = format!("# {}\n\n{md}", n.title);
        }
        if md.len() as u64 > MAX_ENTRY_BYTES { return Err(invalid("Markdown exceeds 50 MiB")); }
        total_bytes = total_bytes.checked_add(md.len() as u64).ok_or_else(|| invalid("archive size overflow"))?;
        check_archive_budget(entries, total_bytes)?;
        zip.start_file(format!("notes/{:03}-{}.md", i + 1, slug(title)), opts).map_err(zip_err)?;
        zip.write_all(md.as_bytes())?;
    }
    let mut import_staging_bytes = 0u64;
    for hash in &images {
        let gif = if animations.contains(hash) { Some(read_stored_image(&store.gif(hash))?) } else { None };
        let mut bytes;
        let rgba;
        if let Some(animation) = &gif {
            if !imaging::is_gif(animation) { return Err(invalid("stored animation is not GIF")); }
            rgba = imaging::decode(animation)?;
            // Preserve files produced by the early first-frame-addressed GIF implementation
            // as well; the importer upgrades those references to full-animation identities.
            if imaging::content_hash(animation, &rgba) != *hash && imaging::pixel_hash(&rgba) != *hash {
                return Err(invalid("stored animation hash mismatch"));
            }
            bytes = imaging::encode_png(&rgba)?;
            if store.original(hash).exists() {
                let fallback = imaging::decode(&read_stored_image(&store.original(hash))?)?;
                if imaging::pixel_hash(&fallback) != imaging::pixel_hash(&rgba) { return Err(invalid("GIF/PNG fallback mismatch")); }
            }
        } else {
            bytes = read_stored_image(&store.original(hash))?;
            rgba = imaging::decode(&bytes)?;
            if imaging::pixel_hash(&rgba) != *hash { return Err(invalid("stored image hash mismatch or missing animation")); }
            if !imaging::is_png(&bytes) { bytes = imaging::encode_png(&rgba)?; }
        }
        if bytes.len() as u64 > MAX_ENTRY_BYTES { return Err(invalid("normalized image exceeds 50 MiB")); }
        // The importer additionally budgets newly generated previews/thumbs. Check the
        // exact same output here so a successful export can fit a fresh-profile import.
        let preview = imaging::fit(&rgba, crate::blob::PREVIEW_PX);
        let thumb = imaging::fit(&preview, crate::blob::THUMB_PX);
        for size in [bytes.len(), gif.as_ref().map_or(0, Vec::len), imaging::encode_webp(&preview)?.len(), imaging::encode_webp(&thumb)?.len()] {
            import_staging_bytes = import_staging_bytes.checked_add(size as u64).ok_or_else(|| invalid("staging size overflow"))?;
        }
        check_archive_budget(0, import_staging_bytes)?;
        total_bytes = total_bytes.checked_add(bytes.len() as u64).ok_or_else(|| invalid("archive size overflow"))?;
        check_archive_budget(entries, total_bytes)?;
        zip.start_file(format!("images/{hash}.png"), stored).map_err(zip_err)?;
        zip.write_all(&bytes)?;
        if let Some(gif) = gif {
            total_bytes = total_bytes.checked_add(gif.len() as u64).ok_or_else(|| invalid("archive size overflow"))?;
            check_archive_budget(entries, total_bytes)?;
            zip.start_file(format!("images/{hash}.gif"), stored).map_err(zip_err)?;
            zip.write_all(&gif)?;
        }
    }
    let summary = Summary { notes: manifest.notes.len(), clips: manifest.clips.len(), images: images.len(), missing_images: referenced.len() - images.len(), skipped_notes };
    zip.start_file("manifest.json", opts).map_err(zip_err)?;
    zip.write_all(&manifest_bytes)?;
    zip.finish().map_err(zip_err)?;
    temporary.as_file().sync_all()?;
    // Verify CRC/readability before replacing an existing export; all output respects the same
    // manifest/entry/archive limits enforced by import.
    {
        let mut verify = zip::ZipArchive::new(std::fs::File::open(temporary.path())?).map_err(zip_err)?;
        validate_archive(&mut verify)?;
        for i in 0..verify.len() {
            let mut entry = verify.by_index(i).map_err(zip_err)?;
            std::io::copy(&mut entry, &mut std::io::sink())?;
        }
    }
    snapshot.commit()?;
    temporary.persist(target).map_err(|e| e.error)?;
    Ok(summary)
}

fn read_stored_image(path: &Path) -> AppResult<Vec<u8>> {
    let mut bytes = Vec::new();
    std::fs::File::open(path)?.take(MAX_ENTRY_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_ENTRY_BYTES { return Err(invalid("image exceeds 50 MiB")); }
    Ok(bytes)
}

fn read_entry(entry: &mut zip::read::ZipFile<'_, std::fs::File>, read_bytes: &mut u64) -> AppResult<Vec<u8>> {
    if entry.size() > MAX_ENTRY_BYTES {
        return Err(AppError::Other(tf("err.entryTooLarge", &[("name", &entry.name().unwrap_or_default())])));
    }
    let mut buf = Vec::with_capacity(entry.size() as usize);
    entry.take(MAX_ENTRY_BYTES + 1).read_to_end(&mut buf)?;
    if buf.len() as u64 > MAX_ENTRY_BYTES { return Err(invalid("actual entry exceeds 50 MiB")); }
    *read_bytes = read_bytes.checked_add(buf.len() as u64).ok_or_else(|| invalid("actual archive size overflow"))?;
    check_archive_budget(0, *read_bytes)?;
    Ok(buf)
}

/// Rewrites image hashes in `s` through `remap` in a single pass. Only whole lowercase-hex runs
/// that are exactly a valid hash are replaced, so a hash is never matched inside a longer
/// token and one replacement's output is never re-replaced by another entry.
fn remap_hashes(s: &str, remap: &HashMap<String, String>) -> String {
    let bytes = s.as_bytes();
    let is_hex = |b: u8| b.is_ascii_digit() || (b'a'..=b'f').contains(&b);
    let mut out = String::with_capacity(s.len());
    let (mut i, mut copied) = (0, 0);
    while i < bytes.len() {
        if !is_hex(bytes[i]) {
            i += 1;
            continue;
        }
        let start = i;
        while i < bytes.len() && is_hex(bytes[i]) {
            i += 1;
        }
        // Hex bytes are ASCII, so `start..i` is on char boundaries.
        if let Some(new) = remap.get(&s[start..i]) {
            out.push_str(&s[copied..start]);
            out.push_str(new);
            copied = i;
        }
    }
    out.push_str(&s[copied..]);
    out
}

/// Hash of an internal image URL (`BLOB_URL<hash>`), if `src` is one.
fn blob_hash_of(src: &str) -> Option<&str> {
    BLOB_URLS.iter().find_map(|prefix| src.strip_prefix(prefix)).filter(|h| is_valid_hash(h))
}

/// Removes image nodes whose internal image is not in the store, so imported notes never show
/// broken images. Unparseable documents are returned unchanged.
fn strip_missing_images_doc(doc: &str, present: &dyn Fn(&str) -> bool) -> String {
    fn walk(v: &mut serde_json::Value, present: &dyn Fn(&str) -> bool) -> bool {
        let Some(obj) = v.as_object_mut() else { return false };
        let mut changed = false;
        let needs_block = obj.get("type").and_then(|v| v.as_str()).is_some_and(|kind| ["doc", "blockquote"].contains(&kind));
        if let Some(serde_json::Value::Array(children)) = obj.get_mut("content") {
            let before = children.len();
            children.retain(|c| {
                let is_image = c.get("type").and_then(|t| t.as_str()) == Some("image");
                let src = c.get("attrs").and_then(|a| a.get("src")).and_then(|s| s.as_str()).unwrap_or_default();
                !(is_image && blob_hash_of(src).is_some_and(|h| !present(h)))
            });
            changed |= children.len() != before;
            for c in children.iter_mut() {
                changed |= walk(c, present);
            }
            if needs_block && children.is_empty() {
                children.push(serde_json::json!({ "type": "paragraph" }));
                changed = true;
            }
        }
        changed
    }
    let Ok(mut v) = serde_json::from_str::<serde_json::Value>(doc) else { return doc.to_string() };
    if walk(&mut v, present) { v.to_string() } else { doc.to_string() }
}

/// Removes single-line `![alt](BLOB_URL<hash>)` Markdown images whose image is not in the store.
fn strip_missing_images_md(md: &str, present: &dyn Fn(&str) -> bool) -> String {
    BLOB_URLS.iter().fold(md.to_string(), |md, prefix| strip_missing_images_md_prefix(&md, present, prefix))
}

fn strip_missing_images_md_prefix(md: &str, present: &dyn Fn(&str) -> bool, prefix: &str) -> String {
    let link = format!("]({prefix}");
    let mut out = String::with_capacity(md.len());
    let mut rest = md;
    while let Some(start) = rest.find("![") {
        let tail = &rest[start..];
        let line_end = tail.find('\n').unwrap_or(tail.len());
        let target = tail[..line_end].find(&link).and_then(|close| {
            let h0 = close + link.len();
            tail[h0..line_end].find(')').map(|p| (h0, h0 + p))
        });
        match target {
            Some((h0, h1)) if is_valid_hash(&tail[h0..h1]) && !present(&tail[h0..h1]) => {
                out.push_str(&rest[..start]);
                rest = &tail[h1 + 1..];
            }
            _ => {
                out.push_str(&rest[..start + 2]);
                rest = &tail[2..];
            }
        }
    }
    out.push_str(rest);
    out
}

fn parse_kind(kind: &str) -> Option<Kind> {
    Some(match kind {
        "text" => Kind::Text,
        "link" => Kind::Link,
        "email" => Kind::Email,
        "color" => Kind::Color,
        "code" => Kind::Code,
        "image" => Kind::Image,
        "files" => Kind::Files,
        _ => return None,
    })
}

/// Imports an export zip. Notes come in hidden (shown from the library) so a large import
/// does not cover the desktop; clips are added as pinned. Only `images/<hash>.png/.gif` entries
/// are read, so archive paths are never written to disk.
pub fn import(pool: &crate::db::Pool, store: &BlobStore, source: &Path, now: i64) -> AppResult<Summary> {
    let storage = crate::storage::lock();
    crate::lifecycle::ensure_available()?;
    import_locked(&storage, &mut *pool.get()?, store, source, now)
}

fn import_locked(_storage: &std::sync::MutexGuard<'_, ()>, conn: &mut Connection, store: &BlobStore, source: &Path, now: i64) -> AppResult<Summary> {
    let mut zip = open_archive(source)?;
    let mut actual_read = 0;
    let mut manifest: Manifest = {
        let mut entry = zip.by_name("manifest.json").map_err(|_| AppError::Other(t("err.notExport")))?;
        serde_json::from_slice(&read_entry(&mut entry, &mut actual_read)?)?
    };
    let referenced = validate_manifest(&mut manifest)?;
    let staging = tempfile::tempdir()?;
    let staging_paths = crate::paths::AppPaths::at(staging.path().to_path_buf());
    staging_paths.ensure()?;
    let staged_store = BlobStore::new(&staging_paths);

    // Re-hash every image so the store stays content-addressed even for edited archives.
    let mut remap: HashMap<String, String> = HashMap::new();
    let mut staged_bytes = 0u64;
    for hash in &referenced {
        let png = read_optional_image(&mut zip, &format!("images/{hash}.png"), &mut actual_read)?;
        let gif = read_optional_image(&mut zip, &format!("images/{hash}.gif"), &mut actual_read)?;
        if manifest.animations.contains(hash) && gif.is_none() { return Err(invalid("declared animation missing")); }
        if gif.as_ref().is_some_and(|bytes| !imaging::is_gif(bytes)) { return Err(invalid("animation sidecar is not GIF")); }
        let Some(bytes) = gif.as_ref().or(png.as_ref()) else { continue };
        let rgba = imaging::decode(bytes)?;
        if let (Some(_), Some(fallback)) = (&gif, &png)
            && imaging::pixel_hash(&imaging::decode(fallback)?) != imaging::pixel_hash(&rgba) {
                return Err(invalid("GIF/PNG fallback mismatch"));
            }
        let actual = imaging::content_hash(bytes, &rgba);
        let newly_staged = !staged_store.original(&actual).exists();
        if imaging::is_png(bytes) {
            staged_store.put_original(&actual, bytes)?;
        } else {
            staged_store.put_original(&actual, &imaging::encode_png(&rgba)?)?;
        }
        if imaging::is_gif(bytes) { staged_store.put_gif(&actual, bytes)?; }
        staged_store.put_derivatives(&actual, &rgba)?;
        if newly_staged {
            let original_size = std::fs::metadata(staged_store.original(&actual))?.len();
            if original_size > MAX_ENTRY_BYTES { return Err(invalid("normalized image exceeds 50 MiB")); }
            let mut files = vec![staged_store.original(&actual), staged_store.preview(&actual), staged_store.thumb(&actual)];
            if staged_store.gif(&actual).exists() { files.push(staged_store.gif(&actual)); }
            for path in files {
                staged_bytes = staged_bytes.checked_add(std::fs::metadata(path)?.len()).ok_or_else(|| invalid("staging size overflow"))?;
            }
            check_archive_budget(0, staged_bytes)?;
        }
        remap.insert(hash.to_string(), actual);
    }
    let fix = |s: &str| remap_hashes(s, &remap);
    // Images missing from the archive are kept if this profile already has them (e.g. when
    // re-importing); otherwise they are counted as missing and the reference is dropped.
    let mut missing: BTreeSet<String> = referenced.iter()
        .filter(|h| !remap.contains_key(*h) && !store.original(h).exists()).cloned().collect();
    let mut resolve = |h: &String| -> Option<String> {
        if let Some(new) = remap.get(h) {
            return Some(new.clone());
        }
        if is_valid_hash(h) && store.original(h).exists() {
            return Some(h.clone());
        }
        missing.insert(h.clone());
        None
    };

    let tx = conn.transaction()?;
    let mut note_count = 0;
    let present = |h: &str| staged_store.original(h).exists() || store.original(h).exists();
    for n in &manifest.notes {
        let (doc, md) = (fix(&n.doc), fix(&n.content_md));
        // Drop images that could not be restored instead of leaving broken image boxes.
        let (doc, md) = (strip_missing_images_doc(&doc, &present), strip_missing_images_md(&md, &present));
        // Compare exactly the values that will be stored, including remapped image identities
        // and clamped decoration. Equal text must not collapse differently decorated notes.
        let title: String = n.title.trim().chars().take(notes::MAX_TITLE_CHARS).collect();
        let color = if notes::is_note_color(&n.color) { n.color.as_str() } else { "yellow" };
        let choices = notes::validate_background_choices(&n.background_choices.iter().filter_map(&mut resolve).collect::<Vec<_>>())?;
        let background = n.background.as_ref().and_then(|bg| resolve(&bg.hash)
            .map(|hash| notes::Background { hash, ..bg.sanitized() }));
        // If only the currently displayed image is missing, retain the other choices
        // and display the first available one. Import never performs a random reroll.
        let background = background.or_else(|| choices.first().map(|hash| notes::Background {
            hash: hash.clone(), ..n.background.as_ref().expect("validated choices have background").sanitized()
        }));
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM notes WHERE deleted_at IS NULL AND title = ?1 AND content_text = ?2
                           AND created_at = ?3 AND doc = ?4 AND content_md = ?5
                           AND color = ?6 AND bg_transparent = ?7 AND bg_hash IS ?8
                           AND (?8 IS NULL OR (bg_tint = ?9 AND bg_blur = ?10 AND bg_pos = ?11))
                           AND (bg_choices = ?12 OR (bg_choices = '[]' AND ?12 = json_array(bg_hash)))
                           AND bg_opacity = ?13)",
            params![title, n.content_text, n.created_at, doc, md, color, n.bg_transparent,
                background.as_ref().map(|bg| bg.hash.as_str()),
                background.as_ref().map_or(notes::DEFAULT_BG_TINT, |bg| bg.tint),
                background.as_ref().is_some_and(|bg| bg.blur), background.as_ref().map_or(50, |bg| bg.pos),
                serde_json::to_string(&choices)?, n.bg_opacity],
            |r| r.get(0),
        )?;
        if exists {
            continue;
        }
        note_count += 1;
        let created = notes::create(
            &tx,
            &NewNote { title: &title, content_text: &n.content_text, color: Some(color), bg_transparent: n.bg_transparent, bg_opacity: Some(n.bg_opacity), at: n.created_at, ..Default::default() },
        )?;
        let blobs: Vec<String> = n.images.iter().filter_map(&mut resolve).collect();
        let content = Content { doc: &doc, text: &n.content_text, markdown: &md, blobs: &blobs };
        notes::update_content(&tx, created.id, &content, n.updated_at)?;
        notes::set_background_with_choices(&tx, created.id, background.as_ref(), &choices)?;
        notes::set_background_lock(&tx, created.id, n.bg_locked)?;
        notes::set_edit_lock(&tx, created.id, n.edit_locked)?;
        notes::set_visible(&tx, created.id, false)?;
    }
    let mut clip_count = 0;
    let import_source = t("misc.importSource");
    for c in &manifest.clips {
        let Some(kind) = parse_kind(&c.kind) else { continue };
        let blob = c.blob_hash.as_ref().and_then(&mut resolve);
        let hash = match (kind, &blob, &c.text) {
            (Kind::Image, Some(b), _) => format!("i:{b}"),
            (Kind::Image, None, _) => continue,
            (Kind::Files, _, Some(t)) => format!("f:{}", crate::clipboard::content_hash(t)),
            (_, _, Some(t)) => format!("t:{}", crate::clipboard::content_hash(t.trim())),
            _ => continue,
        };
        let byte_size = match kind {
            Kind::Image => {
                let hash = blob.as_ref().expect("image imports require a resolved blob");
                // Only read metadata inside the validated store/staging directory.
                // A preserved animation uses its GIF size, matching clipboard capture.
                let path = [staged_store.gif(hash), staged_store.original(hash), store.gif(hash), store.original(hash)]
                    .into_iter().find(|path| path.is_file()).ok_or_else(|| invalid("resolved image missing"))?;
                i64::try_from(std::fs::metadata(path)?.len()).map_err(|_| invalid("image size overflow"))?
            }
            // Archives contain paths, not file contents or their total size. Do not
            // touch those external paths or misreport the path text length as bytes.
            Kind::Files => 0,
            _ => c.text.as_ref().map_or(0, |text| text.len() as i64),
        };
        let clip = NewClip {
            kind: Some(kind),
            text: c.text.as_deref(),
            html: c.html.as_deref(),
            blob_hash: blob.as_deref(),
            width: c.width,
            height: c.height,
            byte_size,
            hash: &hash,
            source_title: Some(&import_source),
            // Display order is first-capture time; keep it across export/import.
            at: c.created_at.min(now),
            ..Default::default()
        };
        // Re-importing an older archive must not replace newer captured payloads.
        let up = clips::upsert_imported(&tx, &clip)?;
        tx.execute("UPDATE clips SET pinned = 1 WHERE id = ?1", params![up.id])?;
        clip_count += 1;
    }
    let mut published = PublishedFiles::default();
    for hash in remap.values().collect::<BTreeSet<_>>() {
        published.publish(&staged_store.original(hash), &store.original(hash))?;
        published.publish(&staged_store.preview(hash), &store.preview(hash))?;
        published.publish(&staged_store.thumb(hash), &store.thumb(hash))?;
        if staged_store.gif(hash).exists() { published.publish(&staged_store.gif(hash), &store.gif(hash))?; }
    }
    tx.commit()?;
    published.committed = true;
    Ok(Summary { notes: note_count, clips: clip_count, images: remap.len(), missing_images: missing.len(), skipped_notes: 0 })
}

fn read_optional_image(zip: &mut zip::ZipArchive<std::fs::File>, name: &str, actual_read: &mut u64) -> AppResult<Option<Vec<u8>>> {
    match zip.by_name(name) {
        Ok(mut entry) => read_entry(&mut entry, actual_read).map(Some),
        Err(zip::result::ZipError::FileNotFound) => Ok(None),
        Err(error) => Err(zip_err(error)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::migrations;
    use crate::paths::AppPaths;
    use image::RgbaImage;

    // Existing format/failure tests use standalone in-memory connections, never
    // pooled connections. Production entry points above always take the pool.
    fn export(conn: &Connection, store: &BlobStore, target: &Path, version: &str, now: i64) -> AppResult<Summary> {
        let storage = crate::storage::lock();
        crate::lifecycle::ensure_available()?;
        export_locked(&storage, conn, store, target, version, now)
    }

    fn import(conn: &mut Connection, store: &BlobStore, source: &Path, now: i64) -> AppResult<Summary> {
        let storage = crate::storage::lock();
        crate::lifecycle::ensure_available()?;
        import_locked(&storage, conn, store, source, now)
    }

    #[test]
    fn portable_archive_keeps_the_target_global_note_title_visibility() {
        use crate::db::settings;
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().join("source")); paths.ensure().unwrap();
        let store = BlobStore::new(&paths);
        let mut source = Connection::open_in_memory().unwrap(); migrations::run(&mut source).unwrap();
        notes::create(&source, &NewNote { title: "Archive title", at: 1, ..Default::default() }).unwrap();
        settings::set(&source, settings::NOTE_TITLE_ALWAYS_VISIBLE, &true).unwrap();
        let archive = dir.path().join("notes.zip");
        assert_eq!(export(&source, &store, &archive, "test", 2).unwrap().notes, 1);
        let mut zip = open_archive(&archive).unwrap();
        let manifest: serde_json::Value = serde_json::from_reader(zip.by_name("manifest.json").unwrap()).unwrap();
        // Portable archives contain notes/clips; global preferences remain local.
        // Existing archives have no title-visibility setting and need no version change.
        assert!(manifest.get("settings").is_none());
        assert!(manifest.get("noteTitleAlwaysVisible").is_none());
        for (index, stored) in [None, Some(false), Some(true)].into_iter().enumerate() {
            let target_paths = AppPaths::at(dir.path().join(format!("target-{index}"))); target_paths.ensure().unwrap();
            let target = BlobStore::new(&target_paths);
            let mut conn = Connection::open_in_memory().unwrap(); migrations::run(&mut conn).unwrap();
            if let Some(value) = stored { settings::set(&conn, settings::NOTE_TITLE_ALWAYS_VISIBLE, &value).unwrap(); }
            assert_eq!(import(&mut conn, &target, &archive, 3).unwrap().notes, 1);
            assert_eq!(settings::get::<bool>(&conn, settings::NOTE_TITLE_ALWAYS_VISIBLE).unwrap(), stored);
            assert_eq!(settings::note_title_always_visible(&conn).unwrap(), stored.unwrap_or(false));
            assert_eq!(import(&mut conn, &target, &archive, 4).unwrap().notes, 0);
            assert_eq!(settings::get::<bool>(&conn, settings::NOTE_TITLE_ALWAYS_VISIBLE).unwrap(), stored);
        }
    }

    fn animation_fixture(root: &Path) -> (Connection, BlobStore, Vec<(String, Vec<u8>)>) {
        let paths = AppPaths::at(root.to_path_buf()); paths.ensure().unwrap();
        let store = BlobStore::new(&paths);
        let mut conn = Connection::open_in_memory().unwrap(); migrations::run(&mut conn).unwrap();
        let first = [255, 0, 0, 255];
        let pixels = RgbaImage::from_pixel(2, 2, image::Rgba(first));
        let inputs = [imaging::test_gif(&[first, [0, 255, 0, 255]]), imaging::test_gif(&[first, [0, 0, 255, 255]]), imaging::encode_png(&pixels).unwrap()];
        let mut images = Vec::new();
        for (index, bytes) in inputs.into_iter().enumerate() {
            let rgba = imaging::decode(&bytes).unwrap();
            let hash = imaging::content_hash(&bytes, &rgba);
            store.put_original(&hash, &imaging::encode_png(&rgba).unwrap()).unwrap();
            if imaging::is_gif(&bytes) { store.put_gif(&hash, &bytes).unwrap(); }
            let note = notes::create(&conn, &NewNote { bg_transparent: index == 0, at: index as i64 + 1, ..Default::default() }).unwrap();
            let doc = serde_json::json!({"type":"doc","content":[{"type":"image","attrs":{"src":format!("{BLOB_URL}{hash}")}}]}).to_string();
            notes::update_content(&conn, note.id, &Content { doc: &doc, markdown: &format!("![]({BLOB_URL}{hash})"), blobs: std::slice::from_ref(&hash), ..Default::default() }, 4).unwrap();
            notes::set_background(&conn, note.id, Some(&notes::Background { hash: hash.clone(), tint: 64, blur: false, pos: 50 })).unwrap();
            images.push((hash, bytes));
        }
        let clip = clips::upsert(&conn, &NewClip { kind: Some(Kind::Image), blob_hash: Some(&images[0].0), hash: &format!("i:{}", images[0].0), at: 5, ..Default::default() }).unwrap();
        clips::set_pinned(&conn, clip.id, true).unwrap();
        (conn, store, images)
    }

    #[test]
    fn gif_roundtrip_preserves_animation_identity_background_and_transparency() {
        let dir = tempfile::tempdir().unwrap();
        let (source, store, images) = animation_fixture(&dir.path().join("source"));
        assert_eq!(images.iter().map(|(hash, _)| hash).collect::<BTreeSet<_>>().len(), 3);
        let archive = dir.path().join("animated.zip");
        assert_eq!(export(&source, &store, &archive, "test", 10).unwrap().images, 3);
        let mut zip = open_archive(&archive).unwrap();
        let mut markdown = String::new();
        zip.by_name(&format!("notes/001-{}.md", slug(""))).unwrap().read_to_string(&mut markdown).unwrap();
        assert!(markdown.contains(&format!("{}.gif", images[0].0)));
        let paths = AppPaths::at(dir.path().join("target")); paths.ensure().unwrap();
        let target = BlobStore::new(&paths);
        let mut conn = Connection::open_in_memory().unwrap(); migrations::run(&mut conn).unwrap();
        assert_eq!(import(&mut conn, &target, &archive, 20).unwrap(), Summary { notes: 3, clips: 1, images: 3, missing_images: 0, skipped_notes: 0 });
        let notes = notes::list(&conn, Filter::All, None, Sort::Created).unwrap();
        for (hash, bytes) in &images {
            let note = notes.iter().find(|note| note.images == [hash.clone()]).unwrap();
            assert_eq!(note.bg_hash.as_ref(), Some(hash));
            assert_eq!(note.bg_transparent, hash == &images[0].0);
            if imaging::is_gif(bytes) { assert_eq!(std::fs::read(target.gif(hash)).unwrap(), *bytes); }
            else { assert!(!target.gif(hash).exists()); }
        }
        assert_eq!(import(&mut conn, &target, &archive, 30).unwrap().notes, 0);
        let again = dir.path().join("again.zip");
        assert_eq!(export(&conn, &target, &again, "test", 40).unwrap().images, 3);
    }

    #[test]
    fn random_pool_exports_unselected_gifs_and_roundtrips_without_reroll_or_partial_commit() {
        let dir = tempfile::tempdir().unwrap();
        let (source, store, images) = animation_fixture(&dir.path().join("source"));
        // Keep only one note with no document images. Two animated images are now
        // referenced solely by its random pool, never by the displayed background.
        source.execute("DELETE FROM clips", []).unwrap();
        source.execute("DELETE FROM note_blobs", []).unwrap();
        source.execute("DELETE FROM notes", []).unwrap();
        let choices: Vec<_> = images.iter().map(|(hash, _)| hash.clone()).collect();
        let selected = notes::Background { hash: choices[2].clone(), tint: 42, blur: true, pos: 0 };
        let note = notes::create(&source, &NewNote { at: 1, ..Default::default() }).unwrap();
        notes::set_background_with_choices(&source, note.id, Some(&selected), &choices).unwrap();
        // Same text and realized image, different pool: these must remain distinct.
        let single = notes::create(&source, &NewNote { at: 1, ..Default::default() }).unwrap();
        notes::set_background(&source, single.id, Some(&selected)).unwrap();
        let archive = dir.path().join("pool.zip");
        assert_eq!(export(&source, &store, &archive, "test", 2).unwrap().images, 3);
        let mut zip = open_archive(&archive).unwrap();
        for (hash, bytes) in &images {
            assert!(zip.by_name(&format!("images/{hash}.png")).is_ok());
            if imaging::is_gif(bytes) { assert!(zip.by_name(&format!("images/{hash}.gif")).is_ok()); }
        }
        for fail in [false, true] {
            let paths = AppPaths::at(dir.path().join(format!("target-{fail}"))); paths.ensure().unwrap();
            let target = BlobStore::new(&paths);
            let mut conn = Connection::open_in_memory().unwrap(); migrations::run(&mut conn).unwrap();
            if fail {
                conn.execute_batch("PRAGMA foreign_keys=ON; CREATE TABLE parent(id INTEGER PRIMARY KEY);
                    CREATE TABLE child(id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
                    CREATE TRIGGER fail_commit AFTER INSERT ON notes BEGIN INSERT INTO child VALUES(999); END;").unwrap();
                assert!(import(&mut conn, &target, &archive, 3).is_err());
                assert!(notes::list(&conn, Filter::All, None, Sort::Created).unwrap().is_empty());
                for hash in &choices {
                    for path in [target.original(hash), target.gif(hash), target.preview(hash), target.thumb(hash)] { assert!(!path.exists()); }
                }
            } else {
                assert_eq!(import(&mut conn, &target, &archive, 3).unwrap(), Summary { notes: 2, clips: 0, images: 3, missing_images: 0, skipped_notes: 0 });
                let restored = notes::list(&conn, Filter::All, None, Sort::Created).unwrap();
                let pool = restored.iter().find(|note| note.bg_choices.len() == choices.len()).unwrap();
                assert_eq!(pool.background(), Some(selected.clone()));
                assert_eq!(pool.bg_choices, choices);
                assert!(pool.images.is_empty());
                for (hash, bytes) in &images {
                    if imaging::is_gif(bytes) { assert_eq!(std::fs::read(target.gif(hash)).unwrap(), *bytes); }
                }
                assert_eq!(import(&mut conn, &target, &archive, 4).unwrap().notes, 0);
            }
        }
    }

    #[test]
    fn missing_or_inconsistent_animation_sidecars_leave_database_and_store_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let (source, store, images) = animation_fixture(&dir.path().join("source"));
        let original = dir.path().join("original.zip");
        export(&source, &store, &original, "test", 1).unwrap();
        for mismatch in [false, true] {
            let broken = dir.path().join(format!("broken-{mismatch}.zip"));
            let mut reader = open_archive(&original).unwrap();
            let mut writer = zip::ZipWriter::new(std::fs::File::create(&broken).unwrap());
            for index in 0..reader.len() {
                let mut entry = reader.by_index(index).unwrap();
                let name = entry.name().unwrap().to_string();
                if !mismatch && name == format!("images/{}.gif", images[0].0) { continue; }
                writer.start_file(&name, SimpleFileOptions::default()).unwrap();
                if mismatch && name == format!("images/{}.png", images[0].0) {
                    writer.write_all(&imaging::encode_png(&RgbaImage::from_pixel(2, 2, image::Rgba([9, 8, 7, 255]))).unwrap()).unwrap();
                } else { std::io::copy(&mut entry, &mut writer).unwrap(); }
            }
            writer.finish().unwrap();
            let paths = AppPaths::at(dir.path().join(format!("target-{mismatch}"))); paths.ensure().unwrap();
            let target = BlobStore::new(&paths);
            let mut conn = Connection::open_in_memory().unwrap(); migrations::run(&mut conn).unwrap();
            assert!(import(&mut conn, &target, &broken, 2).is_err());
            assert!(notes::list(&conn, Filter::All, None, Sort::Created).unwrap().is_empty());
            assert_eq!(std::fs::read_dir(&paths.blobs).unwrap().count(), 0);
        }
    }

    #[test]
    fn animation_files_are_rolled_back_on_import_commit_failure() {
        let dir = tempfile::tempdir().unwrap();
        let (source, store, images) = animation_fixture(&dir.path().join("source"));
        let archive = dir.path().join("source.zip"); export(&source, &store, &archive, "test", 1).unwrap();
        let paths = AppPaths::at(dir.path().join("target")); paths.ensure().unwrap();
        let target = BlobStore::new(&paths);
        let mut conn = Connection::open_in_memory().unwrap(); migrations::run(&mut conn).unwrap();
        conn.execute_batch("PRAGMA foreign_keys=ON; CREATE TABLE parent(id INTEGER PRIMARY KEY);
            CREATE TABLE child(id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
            CREATE TRIGGER fail_commit AFTER INSERT ON notes BEGIN INSERT INTO child VALUES(999); END;").unwrap();
        assert!(import(&mut conn, &target, &archive, 2).is_err());
        assert!(notes::list(&conn, Filter::All, None, Sort::Created).unwrap().is_empty());
        for (hash, _) in images {
            assert!(!target.gif(&hash).exists() && !target.original(&hash).exists());
            assert!(!target.preview(&hash).exists() && !target.thumb(&hash).exists());
        }
    }

    #[test]
    fn same_content_with_distinct_decoration_roundtrips_without_collapsing_or_reimporting() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().join("source")); paths.ensure().unwrap();
        let store = BlobStore::new(&paths);
        let mut source = Connection::open_in_memory().unwrap(); migrations::run(&mut source).unwrap();
        let still = RgbaImage::from_pixel(2, 2, image::Rgba([255, 0, 0, 255]));
        let still_hash = imaging::pixel_hash(&still);
        store.put_original(&still_hash, &imaging::encode_png(&still).unwrap()).unwrap();
        let gif = imaging::test_gif(&[[0, 0, 255, 255], [0, 255, 0, 255]]);
        let frame = imaging::decode(&gif).unwrap();
        // An early GIF address must be remapped before the duplicate comparison.
        let legacy_gif_hash = imaging::pixel_hash(&frame);
        let actual_gif_hash = imaging::content_hash(&gif, &frame);
        store.put_original(&legacy_gif_hash, &imaging::encode_png(&frame).unwrap()).unwrap();
        store.put_gif(&legacy_gif_hash, &gif).unwrap();
        let base = notes::Background { hash: still_hash, tint: 64, blur: false, pos: 50 };
        let decorations = vec![
            ("yellow", false, Some(base.clone())),
            ("blue", false, Some(base.clone())),
            ("yellow", true, Some(base.clone())),
            ("yellow", false, Some(notes::Background { hash: legacy_gif_hash.clone(), ..base.clone() })),
            ("yellow", false, Some(notes::Background { tint: 42, ..base.clone() })),
            ("yellow", false, Some(notes::Background { blur: true, ..base.clone() })),
            ("yellow", false, Some(notes::Background { pos: 0, ..base.clone() })),
            ("yellow", false, None),
        ];
        let mut expected = BTreeSet::new();
        for (color, transparent, background) in decorations {
            let note = notes::create(&source, &NewNote { title: "same", content_text: "same", color: Some(color), bg_transparent: transparent, at: 1, ..Default::default() }).unwrap();
            notes::update_content(&source, note.id, &Content { doc: notes::EMPTY_DOC, text: "same", markdown: "same", blobs: &[] }, 2).unwrap();
            notes::set_background(&source, note.id, background.as_ref()).unwrap();
            let mapped = background.map(|bg| if bg.hash == legacy_gif_hash { notes::Background { hash: actual_gif_hash.clone(), ..bg } } else { bg });
            expected.insert(serde_json::to_string(&(color, transparent, mapped)).unwrap());
        }
        let archive = dir.path().join("decorations.zip");
        assert_eq!(export(&source, &store, &archive, "test", 10).unwrap().notes, 8);
        let paths_b = AppPaths::at(dir.path().join("target")); paths_b.ensure().unwrap();
        let target = BlobStore::new(&paths_b);
        let mut conn = Connection::open_in_memory().unwrap(); migrations::run(&mut conn).unwrap();
        assert_eq!(import(&mut conn, &target, &archive, 20).unwrap().notes, 8);
        let actual: BTreeSet<_> = notes::list(&conn, Filter::All, None, Sort::Created).unwrap().iter()
            .map(|note| serde_json::to_string(&(&note.color, note.bg_transparent, note.background())).unwrap()).collect();
        assert_eq!(actual, expected);
        assert_eq!(std::fs::read(target.gif(&actual_gif_hash)).unwrap(), gif);
        assert_eq!(import(&mut conn, &target, &archive, 30).unwrap().notes, 0);
        assert_eq!(notes::list(&conn, Filter::All, None, Sort::Created).unwrap().len(), 8);
    }

    #[test]
    fn custom_note_colors_roundtrip_and_reimport_preserve_current_edits() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().join("source")); paths.ensure().unwrap();
        let store = BlobStore::new(&paths);
        let mut source = Connection::open_in_memory().unwrap(); migrations::run(&mut source).unwrap();
        let colors = ["#000000", "#aBcDeF", "#FFFFFF", "pink"];
        for color in colors {
            notes::create(&source, &NewNote { color: Some(color), at: 1, ..Default::default() }).unwrap();
        }
        let archive = dir.path().join("custom-colors.zip");
        assert_eq!(export(&source, &store, &archive, "test", 10).unwrap().notes, 4);
        let target_paths = AppPaths::at(dir.path().join("target")); target_paths.ensure().unwrap();
        let target = BlobStore::new(&target_paths);
        let mut conn = Connection::open_in_memory().unwrap(); migrations::run(&mut conn).unwrap();
        assert_eq!(import(&mut conn, &target, &archive, 20).unwrap().notes, 4);
        let imported = notes::list(&conn, Filter::All, None, Sort::Created).unwrap();
        assert_eq!(imported.iter().map(|note| note.color.as_str()).collect::<BTreeSet<_>>(), colors.into_iter().collect());
        assert_eq!(import(&mut conn, &target, &archive, 30).unwrap().notes, 0);
        let edited = imported.iter().find(|note| note.color == "#aBcDeF").unwrap();
        notes::patch(&conn, edited.id, &notes::Patch { color: Some("#345678".into()), ..Default::default() }, 40).unwrap();
        let before = serde_json::to_value(notes::get(&conn, edited.id).unwrap().unwrap()).unwrap();
        assert_eq!(import(&mut conn, &target, &archive, 50).unwrap().notes, 1);
        assert_eq!(serde_json::to_value(notes::get(&conn, edited.id).unwrap().unwrap()).unwrap(), before);
        // Historical unsupported archive colors retain the existing yellow fallback.
        source.execute("UPDATE notes SET color='rgb(1,2,3)'", []).unwrap();
        let legacy = dir.path().join("unsupported-color.zip");
        export(&source, &store, &legacy, "test", 60).unwrap();
        assert_eq!(import(&mut conn, &target, &legacy, 70).unwrap().notes, 1);
        assert!(notes::list(&conn, Filter::All, None, Sort::Created).unwrap().iter().any(|note| note.color == "yellow"));
    }

    #[test]
    fn the_edit_lock_survives_export_and_import() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().join("source")); paths.ensure().unwrap();
        let store = BlobStore::new(&paths);
        let mut source = Connection::open_in_memory().unwrap(); migrations::run(&mut source).unwrap();
        for title in ["locked", "open"] {
            let note = notes::create(&source, &NewNote { title, content_text: title, at: 1, ..Default::default() }).unwrap();
            notes::set_edit_lock(&source, note.id, title == "locked").unwrap();
        }
        let archive = dir.path().join("lock.zip");
        assert_eq!(export(&source, &store, &archive, "test", 10).unwrap().notes, 2);
        let mut zip = open_archive(&archive).unwrap();
        let manifest: serde_json::Value = serde_json::from_reader(zip.by_name("manifest.json").unwrap()).unwrap();
        // Only a locked note carries the field, so other archives look as they did before.
        assert_eq!(manifest["notes"].as_array().unwrap().iter().filter(|note| note.get("editLocked").is_some()).count(), 1);
        let paths_b = AppPaths::at(dir.path().join("target")); paths_b.ensure().unwrap();
        let target = BlobStore::new(&paths_b);
        let mut conn = Connection::open_in_memory().unwrap(); migrations::run(&mut conn).unwrap();
        assert_eq!(import(&mut conn, &target, &archive, 20).unwrap().notes, 2);
        for note in notes::list(&conn, Filter::All, None, Sort::Created).unwrap() {
            assert_eq!(note.edit_locked, note.title == "locked", "{}", note.title);
        }
    }

    #[test]
    fn background_opacity_roundtrip_and_reimport_preserve_current_note_payload_and_appearance() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().join("source")); paths.ensure().unwrap();
        let store = BlobStore::new(&paths);
        let mut source = Connection::open_in_memory().unwrap(); migrations::run(&mut source).unwrap();
        let appearances = [(false, 0), (false, 37), (false, 100), (true, 61)];
        for (transparent, opacity) in appearances {
            let note = notes::create(&source, &NewNote {
                title: "same", content_text: "same", color: Some("blue"),
                bg_transparent: transparent, bg_opacity: Some(opacity), at: 1, ..Default::default()
            }).unwrap();
            notes::update_content(&source, note.id, &Content {
                doc: notes::EMPTY_DOC, text: "same", markdown: "same", blobs: &[],
            }, 2).unwrap();
        }
        let archive = dir.path().join("opacity.zip");
        assert_eq!(export(&source, &store, &archive, "test", 10).unwrap().notes, 4);
        let mut zip = open_archive(&archive).unwrap();
        let manifest: serde_json::Value = serde_json::from_reader(zip.by_name("manifest.json").unwrap()).unwrap();
        assert!(manifest["notes"].as_array().unwrap().iter().all(|note| note.get("bgOpacity").is_some()));
        let paths_b = AppPaths::at(dir.path().join("target")); paths_b.ensure().unwrap();
        let target = BlobStore::new(&paths_b);
        let mut conn = Connection::open_in_memory().unwrap(); migrations::run(&mut conn).unwrap();
        assert_eq!(import(&mut conn, &target, &archive, 20).unwrap().notes, 4);
        let restored = notes::list(&conn, Filter::All, None, Sort::Created).unwrap();
        assert_eq!(restored.iter().map(|note| (note.bg_transparent, note.bg_opacity)).collect::<BTreeSet<_>>(),
            appearances.into_iter().collect());
        assert_eq!(import(&mut conn, &target, &archive, 30).unwrap().notes, 0);

        // Import never overwrites a currently edited note. Changed payload or
        // decoration is a distinct note under the existing archive dedup policy.
        let edited_id = restored.iter().find(|note| note.bg_opacity == 37).unwrap().id;
        let edited_doc = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"current"}]}]}"#;
        notes::update_content(&conn, edited_id, &Content {
            doc: edited_doc, text: "current", markdown: "current", blobs: &[],
        }, 40).unwrap();
        conn.execute(
            "UPDATE notes SET title='current', color='green', bg_opacity=82, bg_transparent=1 WHERE id=?1",
            [edited_id],
        ).unwrap();
        let before = serde_json::to_value(notes::get(&conn, edited_id).unwrap().unwrap()).unwrap();
        assert_eq!(import(&mut conn, &target, &archive, 50).unwrap().notes, 1);
        assert_eq!(serde_json::to_value(notes::get(&conn, edited_id).unwrap().unwrap()).unwrap(), before);
        assert_eq!(notes::list(&conn, Filter::All, None, Sort::Created).unwrap().len(), 5);
        assert_eq!(import(&mut conn, &target, &archive, 60).unwrap().notes, 0);
    }

    #[test]
    fn archive_waiters_do_not_reserve_pool_connections_before_storage() {
        use std::sync::mpsc;
        use std::time::{Duration, Instant};

        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().join("profile"));
        paths.ensure().unwrap();
        // One connection is the smallest pool that deterministically exposes the
        // same inversion as four archive callers consuming the production pool.
        let pool = r2d2::Pool::builder().max_size(1)
            .connection_timeout(Duration::from_secs(2))
            .build(r2d2_sqlite::SqliteConnectionManager::file(&paths.db)).unwrap();
        migrations::run(&mut pool.get().unwrap()).unwrap();
        let archive = dir.path().join("input.zip");
        super::export(&pool, &BlobStore::new(&paths), &archive, "test", 1).unwrap();

        for importing in [false, true] {
            let storage = crate::storage::lock();
            let (started_tx, started_rx) = mpsc::channel();
            let (done_tx, done_rx) = mpsc::channel();
            let worker_pool = pool.clone();
            let worker_paths = paths.clone();
            let source = archive.clone();
            let target = dir.path().join("output.zip");
            let worker = std::thread::spawn(move || {
                let store = BlobStore::new(&worker_paths);
                started_tx.send(()).unwrap();
                let result = if importing {
                    super::import(&worker_pool, &store, &source, 2)
                } else {
                    super::export(&worker_pool, &store, &target, "test", 2)
                };
                done_tx.send(result).unwrap();
            });
            started_rx.recv_timeout(Duration::from_secs(2)).unwrap();
            // Exercise real pool checkouts while the archive thread contends on
            // storage. In the old pool->storage order this times out immediately
            // after that thread reserves the sole connection.
            let deadline = Instant::now() + Duration::from_millis(250);
            let mut pool_error = None;
            let mut checkouts = 0;
            while Instant::now() < deadline {
                match pool.get_timeout(Duration::from_millis(50)) {
                    Ok(conn) => {
                        assert_eq!(conn.query_row("SELECT 1", [], |row| row.get::<_, i32>(0)).unwrap(), 1);
                        checkouts += 1;
                    }
                    Err(error) => { pool_error = Some(error.to_string()); break; }
                }
                std::thread::yield_now();
            }
            let completed_while_locked = done_rx.try_recv().is_ok();
            drop(storage);
            worker.join().unwrap();
            assert!(!completed_while_locked, "archive bypassed the storage barrier");
            assert!(pool_error.is_none(), "archive held pool connection while waiting for storage: {pool_error:?}");
            assert!(checkouts > 0);
            let result = done_rx.recv_timeout(Duration::from_secs(2)).unwrap().unwrap();
            assert_eq!((result.notes, result.clips, result.images), (0, 0, 0));
        }
    }

    #[test]
    fn roundtrip_notes_clips_and_images() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().join("a"));
        paths.ensure().unwrap();
        let store = BlobStore::new(&paths);
        let mut conn = Connection::open_in_memory().unwrap();
        migrations::run(&mut conn).unwrap();

        let img = RgbaImage::from_pixel(4, 4, image::Rgba([10, 20, 30, 255]));
        let hash = imaging::pixel_hash(&img);
        store.put_original(&hash, &imaging::encode_png(&img).unwrap()).unwrap();

        let n = notes::create(&conn, &NewNote { title: "장보기/목록", content_text: "우유", at: 1, ..Default::default() }).unwrap();
        let md = format!("우유\n\n![]({BLOB_URL}{hash})");
        let doc = format!(r#"{{"type":"doc","content":[{{"type":"image","attrs":{{"src":"{BLOB_URL}{hash}"}}}}]}}"#);
        let blobs = [hash.clone()];
        notes::update_content(&conn, n.id, &Content { doc: &doc, text: "우유", markdown: &md, blobs: &blobs }, 2).unwrap();
        let bg_img = RgbaImage::from_pixel(3, 3, image::Rgba([200, 100, 50, 255]));
        let bg_hash = imaging::pixel_hash(&bg_img);
        store.put_original(&bg_hash, &imaging::encode_png(&bg_img).unwrap()).unwrap();
        let bg = notes::Background { hash: bg_hash.clone(), tint: 40, blur: true, pos: 20 };
        notes::set_background(&conn, n.id, Some(&bg)).unwrap();
        let up = clips::upsert(&conn, &NewClip { kind: Some(Kind::Text), text: Some("주소"), byte_size: 6, hash: "t:x", at: 3, ..Default::default() }).unwrap();
        clips::set_pinned(&conn, up.id, true).unwrap();
        clips::upsert(&conn, &NewClip { kind: Some(Kind::Text), text: Some("임시"), byte_size: 6, hash: "t:y", at: 3, ..Default::default() }).unwrap();

        let zip_path = dir.path().join("export.zip");
        let out = export(&conn, &store, &zip_path, "0.1.0", 10).unwrap();
        assert_eq!(out, Summary { notes: 1, clips: 1, images: 2, missing_images: 0, skipped_notes: 0 });

        let mut archive = zip::ZipArchive::new(std::fs::File::open(&zip_path).unwrap()).unwrap();
        let mut md_file = String::new();
        archive.by_name("notes/001-장보기_목록.md").unwrap().read_to_string(&mut md_file).unwrap();
        assert!(md_file.starts_with("# 장보기/목록"));
        assert!(md_file.contains(&format!("](../images/{hash}.png)")));

        // Import into a fresh profile.
        let paths_b = AppPaths::at(dir.path().join("b"));
        paths_b.ensure().unwrap();
        let store_b = BlobStore::new(&paths_b);
        let mut conn_b = Connection::open_in_memory().unwrap();
        migrations::run(&mut conn_b).unwrap();
        let back = import(&mut conn_b, &store_b, &zip_path, 20).unwrap();
        assert_eq!(back, Summary { notes: 1, clips: 1, images: 2, missing_images: 0, skipped_notes: 0 });
        let imported = notes::list(&conn_b, Filter::Hidden, None, Sort::Updated).unwrap();
        assert_eq!((imported[0].title.as_str(), imported[0].images.clone()), ("장보기/목록", vec![hash.clone()]));
        assert_eq!(imported[0].background(), Some(bg));
        assert!(store_b.original(&bg_hash).exists());
        assert!(store_b.original(&hash).exists() && store_b.thumb(&hash).exists());
        let again = import(&mut conn_b, &store_b, &zip_path, 30).unwrap();
        assert_eq!(again.notes, 0, "re-import must skip existing notes");
        let pinned: i64 = conn_b.query_row("SELECT count(*) FROM clips WHERE pinned = 1", [], |r| r.get(0)).unwrap();
        assert_eq!(pinned, 1);
    }

    #[test]
    fn export_skips_notes_past_document_limits_and_reports_them() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().join("a"));
        paths.ensure().unwrap();
        let store = BlobStore::new(&paths);
        let mut conn = Connection::open_in_memory().unwrap();
        migrations::run(&mut conn).unwrap();
        notes::create(&conn, &NewNote { title: "ok", content_text: "small", at: 1, ..Default::default() }).unwrap();
        // Written by an older version without the shared limit: 120,000 nodes.
        let big = notes::create(&conn, &NewNote { title: "log", content_text: "x", at: 2, ..Default::default() }).unwrap();
        let paragraphs: Vec<_> = (0..60_000).map(|_| serde_json::json!({ "type": "paragraph", "content": [{ "type": "text", "text": "x" }] })).collect();
        let doc = serde_json::json!({ "type": "doc", "content": paragraphs }).to_string();
        notes::update_content(&conn, big.id, &Content { doc: &doc, text: "x", markdown: "x", blobs: &[] }, 3).unwrap();

        let zip_path = dir.path().join("export.zip");
        let out = export(&conn, &store, &zip_path, "0.2.0", 10).unwrap();
        assert_eq!(out, Summary { notes: 1, clips: 0, images: 0, missing_images: 0, skipped_notes: 1 });
    }

    #[test]
    fn remap_replaces_whole_hashes_once() {
        let (a, b, c) = ("a".repeat(64), "b".repeat(64), "c".repeat(64));
        // a -> b and b -> c must not chain into a -> c.
        let remap: HashMap<String, String> = [(a.clone(), b.clone()), (b.clone(), c.clone())].into();
        let s = format!("{BLOB_URL}{a} {BLOB_URL}{b} x{a}f");
        assert_eq!(remap_hashes(&s, &remap), format!("{BLOB_URL}{b} {BLOB_URL}{c} x{a}f"));
        assert_eq!(remap_hashes("한글 abc", &remap), "한글 abc");
    }

    #[test]
    fn image_only_notes_are_distinct_and_missing_images_counted() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().join("a"));
        paths.ensure().unwrap();
        let store = BlobStore::new(&paths);
        let mut conn = Connection::open_in_memory().unwrap();
        migrations::run(&mut conn).unwrap();

        let img = RgbaImage::from_pixel(2, 2, image::Rgba([1, 2, 3, 255]));
        let present = imaging::pixel_hash(&img);
        store.put_original(&present, &imaging::encode_png(&img).unwrap()).unwrap();
        let absent = "d".repeat(64);
        for hash in [&present, &absent] {
            let n = notes::create(&conn, &NewNote { at: 1, ..Default::default() }).unwrap();
            let doc = format!(r#"{{"type":"doc","content":[{{"type":"image","attrs":{{"src":"{BLOB_URL}{hash}"}}}}]}}"#);
            let blobs = [hash.clone()];
            notes::update_content(&conn, n.id, &Content { doc: &doc, blobs: &blobs, ..Default::default() }, 1).unwrap();
        }
        let zip_path = dir.path().join("export.zip");
        assert_eq!(export(&conn, &store, &zip_path, "0.1.0", 10).unwrap().missing_images, 1);

        let paths_b = AppPaths::at(dir.path().join("b"));
        paths_b.ensure().unwrap();
        let store_b = BlobStore::new(&paths_b);
        let mut conn_b = Connection::open_in_memory().unwrap();
        migrations::run(&mut conn_b).unwrap();
        let back = import(&mut conn_b, &store_b, &zip_path, 20).unwrap();
        assert_eq!(back, Summary { notes: 2, clips: 0, images: 1, missing_images: 1, skipped_notes: 0 });
        // The unrestorable image is removed from the document instead of showing as broken.
        let docs: Vec<String> = conn_b.prepare("SELECT doc FROM notes").unwrap()
            .query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
        assert!(docs.iter().all(|d| !d.contains(&absent)));
        assert!(docs.iter().all(|d| document_images(d).is_ok()), "missing-image removal must leave editable, exportable documents");
        assert_eq!(import(&mut conn_b, &store_b, &zip_path, 30).unwrap().notes, 0);
        let repaired = dir.path().join("repaired.zip");
        assert_eq!(export(&conn_b, &store_b, &repaired, "0.1.0", 40).unwrap().missing_images, 0);
        assert_eq!(import(&mut conn_b, &store_b, &repaired, 50).unwrap().notes, 0);
    }

    #[test]
    fn strips_missing_markdown_images_only() {
        let (keep, gone) = ("a".repeat(64), "b".repeat(64));
        let md = format!("x ![p]({BLOB_URL}{keep}) y ![q]({BLOB_URL}{gone}) z ![r](https://e.com/i.png)");
        let out = strip_missing_images_md(&md, &|h| h == keep);
        assert_eq!(out, format!("x ![p]({BLOB_URL}{keep}) y  z ![r](https://e.com/i.png)"));
    }

    #[test]
    fn pinned_clip_html_roundtrips() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().join("a"));
        paths.ensure().unwrap();
        let store = BlobStore::new(&paths);
        let mut conn = Connection::open_in_memory().unwrap();
        migrations::run(&mut conn).unwrap();
        let hash = format!("t:{}", crate::clipboard::content_hash("굵게"));
        let clip = NewClip { kind: Some(Kind::Text), text: Some("굵게"), html: Some("<b>굵게</b>"), hash: &hash, at: 1, ..Default::default() };
        let id = clips::upsert(&conn, &clip).unwrap().id;
        conn.execute("UPDATE clips SET pinned = 1 WHERE id = ?1", [id]).unwrap();
        let zip_path = dir.path().join("export.zip");
        export(&conn, &store, &zip_path, "0.1.0", 10).unwrap();

        let paths_b = AppPaths::at(dir.path().join("b"));
        paths_b.ensure().unwrap();
        let store_b = BlobStore::new(&paths_b);
        let mut conn_b = Connection::open_in_memory().unwrap();
        migrations::run(&mut conn_b).unwrap();
        import(&mut conn_b, &store_b, &zip_path, 20).unwrap();
        let html: Option<String> = conn_b.query_row("SELECT html FROM clips", [], |r| r.get(0)).unwrap();
        assert_eq!(html.as_deref(), Some("<b>굵게</b>"));
    }

    #[test]
    fn older_archive_preserves_current_clip_payloads_and_restores_known_image_sizes() {
        let dir = tempfile::tempdir().unwrap();
        let (mut conn, store, images) = animation_fixture(&dir.path().join("source"));
        let mut image_ids = Vec::new();
        for index in [0, 2] {
            let (blob, bytes) = &images[index];
            let id = clips::upsert(&conn, &NewClip {
                kind: Some(Kind::Image), blob_hash: Some(blob), width: Some(2), height: Some(2),
                byte_size: bytes.len() as i64, hash: &format!("i:{blob}"), at: 5, ..Default::default()
            }).unwrap().id;
            image_ids.push(id);
        }
        let path = "Z:\\nonexistent-fixture\\changed.png";
        let file_hash = format!("f:{}", crate::clipboard::content_hash(path));
        let file = NewClip {
            kind: Some(Kind::Files), text: Some(path), blob_hash: Some(&images[0].0),
            width: Some(2), height: Some(2), byte_size: 777, hash: &file_hash, at: 5, ..Default::default()
        };
        let file_id = clips::upsert(&conn, &file).unwrap().id;
        let text_hash = format!("t:{}", crate::clipboard::content_hash("fixture text"));
        let text = NewClip {
            kind: Some(Kind::Text), text: Some(" fixture text "), html: Some("<b>fixture text</b>"),
            byte_size: 14, hash: &text_hash, at: 5, ..Default::default()
        };
        let text_id = clips::upsert(&conn, &text).unwrap().id;
        for id in image_ids.iter().copied().chain([file_id, text_id]) {
            clips::set_pinned(&conn, id, true).unwrap();
            clips::mark_used(&conn, id, 6).unwrap();
        }
        let archive = dir.path().join("older.zip");
        export(&conn, &store, &archive, "test", 10).unwrap();
        clips::upsert(&conn, &NewClip {
            blob_hash: Some(&images[2].0), width: Some(8), height: Some(4), byte_size: 888, at: 20, ..file
        }).unwrap();
        clips::upsert(&conn, &NewClip {
            text: Some("fixture text\n"), html: Some("<i>fixture text</i>"), byte_size: 13, at: 20, ..text
        }).unwrap();
        let payload = |conn: &Connection, id| {
            conn.query_row(
                "SELECT kind, text, html, blob_hash, width, height, byte_size, created_at, pinned, use_count FROM clips WHERE id=?1",
                [id], |r| Ok((
                    r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?,
                    r.get::<_, Option<String>>(3)?, r.get::<_, Option<u32>>(4)?, r.get::<_, Option<u32>>(5)?,
                    r.get::<_, i64>(6)?, r.get::<_, i64>(7)?, r.get::<_, bool>(8)?, r.get::<_, i64>(9)?,
                )),
            ).unwrap()
        };
        let ids: Vec<_> = image_ids.into_iter().chain([file_id, text_id]).collect();
        let before: Vec<_> = ids.iter().map(|id| payload(&conn, *id)).collect();
        assert_eq!(import(&mut conn, &store, &archive, 30).unwrap().clips, 4);
        assert_eq!(clips::count(&conn).unwrap(), 4);
        assert_eq!(ids.iter().map(|id| payload(&conn, *id)).collect::<Vec<_>>(), before);

        let paths = AppPaths::at(dir.path().join("fresh")); paths.ensure().unwrap();
        let mut fresh = Connection::open_in_memory().unwrap(); migrations::run(&mut fresh).unwrap();
        import(&mut fresh, &BlobStore::new(&paths), &archive, 40).unwrap();
        for index in [0, 2] {
            let size: i64 = fresh.query_row("SELECT byte_size FROM clips WHERE hash=?1", [format!("i:{}", images[index].0)], |r| r.get(0)).unwrap();
            assert_eq!(size, images[index].1.len() as i64, "GIF/PNG use actual archived image bytes");
        }
        let file_size: i64 = fresh.query_row("SELECT byte_size FROM clips WHERE hash=?1", [file_hash], |r| r.get(0)).unwrap();
        assert_eq!(file_size, 0, "archive does not contain external file sizes");
    }

    #[test]
    fn imports_v1_manifest_without_background() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = Connection::open_in_memory().unwrap();
        migrations::run(&mut conn).unwrap();
        let paths = AppPaths::at(dir.path().join("p"));
        paths.ensure().unwrap();
        for (i, fmt) in [FORMAT, LEGACY_FORMATS[0], LEGACY_FORMATS[1]].into_iter().enumerate() {
            let path = dir.path().join(format!("old-{i}.zip"));
            let manifest = format!(
                r#"{{"format":"{fmt}","version":1,"appVersion":"0.1.0","exportedAt":1,
                "notes":[{{"title":"옛 메모 {i}","color":"blue","doc":"{{}}","contentText":"본문","contentMd":"본문",
                          "createdAt":1,"updatedAt":2,"images":[]}}],"clips":[]}}"#
            );
            let mut z = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
            z.start_file("manifest.json", SimpleFileOptions::default()).unwrap();
            z.write_all(manifest.as_bytes()).unwrap();
            z.finish().unwrap();
            let out = import(&mut conn, &BlobStore::new(&paths), &path, 10).unwrap();
            assert_eq!(out.notes, 1);
        }
        let listed = notes::list(&conn, Filter::Hidden, None, Sort::Updated).unwrap();
        assert_eq!(listed.len(), 3);
        assert!(listed.iter().all(|n| n.background().is_none()));
        assert!(listed.iter().all(|n| n.bg_opacity == 100 && !n.bg_transparent));
    }

    #[test]
    fn legacy_transparency_defaults_opacity_and_invalid_opacity_rejects_entire_archive() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().join("target")); paths.ensure().unwrap();
        let store = BlobStore::new(&paths);
        let mut conn = Connection::open_in_memory().unwrap(); migrations::run(&mut conn).unwrap();
        let base = serde_json::json!({
            "title":"fixture", "color":"blue", "doc":notes::EMPTY_DOC,
            "contentText":"", "contentMd":"", "createdAt":1, "updatedAt":1, "images":[],
            "bgTransparent":true
        });
        for (index, opacity) in [None, Some(-1), Some(101), Some(256)].into_iter().enumerate() {
            let mut note = base.clone();
            if let Some(value) = opacity { note["bgOpacity"] = value.into(); }
            let archive = dir.path().join(format!("opacity-validation-{index}.zip"));
            let mut zip = zip::ZipWriter::new(std::fs::File::create(&archive).unwrap());
            zip.start_file("manifest.json", SimpleFileOptions::default()).unwrap();
            let mut valid_first = base.clone();
            if opacity.is_some() { valid_first["title"] = format!("new valid note {index}").into(); }
            zip.write_all(serde_json::json!({
                "format":FORMAT, "version":1, "appVersion":"test", "exportedAt":1,
                "notes":[valid_first, note], "clips":[]
            }).to_string().as_bytes()).unwrap();
            zip.finish().unwrap();
            if opacity.is_none() {
                assert_eq!(import(&mut conn, &store, &archive, 2).unwrap().notes, 1);
                let restored = notes::list(&conn, Filter::All, None, Sort::Created).unwrap();
                assert_eq!((restored[0].bg_opacity, restored[0].bg_transparent), (100, true));
            } else {
                let before = serde_json::to_value(notes::list(&conn, Filter::All, None, Sort::Created).unwrap()).unwrap();
                assert!(import(&mut conn, &store, &archive, 3).is_err());
                assert_eq!(serde_json::to_value(notes::list(&conn, Filter::All, None, Sort::Created).unwrap()).unwrap(), before);
                assert_eq!(std::fs::read_dir(&paths.blobs).unwrap().count(), 0);
            }
        }
    }

    #[test]
    fn rejects_foreign_zip() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("x.zip");
        let mut z = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
        z.start_file("hello.txt", SimpleFileOptions::default()).unwrap();
        z.write_all(b"hi").unwrap();
        z.finish().unwrap();
        let mut conn = Connection::open_in_memory().unwrap();
        migrations::run(&mut conn).unwrap();
        let paths = AppPaths::at(dir.path().join("p"));
        assert!(import(&mut conn, &BlobStore::new(&paths), &path, 0).is_err());
    }

    fn image_fixture(root: &Path) -> (Connection, BlobStore, Vec<String>) {
        let paths = AppPaths::at(root.to_path_buf());
        paths.ensure().unwrap();
        let store = BlobStore::new(&paths);
        let mut conn = Connection::open_in_memory().unwrap();
        migrations::run(&mut conn).unwrap();
        let mut hashes = Vec::new();
        for red in [10, 20] {
            let img = RgbaImage::from_pixel(2, 2, image::Rgba([red, 30, 40, 255]));
            let hash = imaging::pixel_hash(&img);
            store.put_original(&hash, &imaging::encode_png(&img).unwrap()).unwrap();
            let note = notes::create(&conn, &NewNote { at: red as i64, ..Default::default() }).unwrap();
            let doc = serde_json::json!({ "type":"doc", "content":[{ "type":"image", "attrs":{ "src":format!("{BLOB_URL}{hash}") } }] }).to_string();
            notes::update_content(&conn, note.id, &Content { doc: &doc, blobs: std::slice::from_ref(&hash), ..Default::default() }, 1).unwrap();
            hashes.push(hash);
        }
        (conn, store, hashes)
    }

    #[test]
    fn export_read_failure_preserves_existing_archive() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let (conn, store, hashes) = image_fixture(&dir.path().join("source"));
        let target = dir.path().join("existing.zip");
        export(&conn, &store, &target, "test", 1).unwrap();
        let previous = std::fs::read(&target).unwrap();
        let _locked = std::fs::OpenOptions::new().read(true).share_mode(0).open(store.original(&hashes[0])).unwrap();
        assert!(export(&conn, &store, &target, "test", 2).is_err());
        assert_eq!(std::fs::read(&target).unwrap(), previous);
    }

    #[test]
    fn import_commit_failure_removes_new_files_and_keeps_existing_files() {
        let dir = tempfile::tempdir().unwrap();
        let (source, store, hashes) = image_fixture(&dir.path().join("source"));
        let archive = dir.path().join("fixture.zip");
        export(&source, &store, &archive, "test", 1).unwrap();
        let paths = AppPaths::at(dir.path().join("target"));
        paths.ensure().unwrap();
        let target = BlobStore::new(&paths);
        target.put_original(&hashes[0], &std::fs::read(store.original(&hashes[0])).unwrap()).unwrap();
        let existing_bytes = std::fs::read(target.original(&hashes[0])).unwrap();
        let mut conn = Connection::open_in_memory().unwrap();
        migrations::run(&mut conn).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;
            CREATE TABLE review_parent(id INTEGER PRIMARY KEY);
            CREATE TABLE review_child(id INTEGER REFERENCES review_parent(id) DEFERRABLE INITIALLY DEFERRED);
            CREATE TRIGGER review_fail_commit AFTER INSERT ON notes BEGIN INSERT INTO review_child VALUES(999); END;").unwrap();
        assert!(import(&mut conn, &target, &archive, 2).is_err());
        let count: i64 = conn.query_row("SELECT count(*) FROM notes", [], |r| r.get(0)).unwrap();
        assert_eq!(count, 0);
        assert_eq!(std::fs::read(target.original(&hashes[0])).unwrap(), existing_bytes);
        assert!(!target.original(&hashes[1]).exists());
        assert!(!target.thumb(&hashes[0]).exists());
        assert!(!target.preview(&hashes[1]).exists());
    }

    #[test]
    fn document_and_archive_boundaries_are_enforced() {
        assert!(document_images("{}").is_err());
        assert!(document_images(r#"{"type":"doc","content":[{"type":"script"}]}"#).is_err());
        assert!(document_images(r#"{"type":"doc","content":[{"type":"image","attrs":{"src":"https://example.test/a.png"}}]}"#).is_err());
        let mut value = serde_json::json!({ "type":"paragraph" });
        for _ in 0..MAX_DOC_DEPTH + 1 { value = serde_json::json!({ "type":"blockquote", "content":[value] }); }
        assert!(document_images(&serde_json::json!({ "type":"doc", "content":[value] }).to_string()).is_err());
        assert!(check_archive_budget(MAX_ARCHIVE_ENTRIES, MAX_ARCHIVE_BYTES).is_ok());
        assert!(check_archive_budget(MAX_ARCHIVE_ENTRIES + 1, 0).is_err());
        assert!(check_archive_budget(1, MAX_ARCHIVE_BYTES + 1).is_err());
    }

    #[test]
    fn streaming_document_images_matches_dom_oracle_on_valid_and_invalid_inputs() {
        let h1 = "a".repeat(64);
        let h2 = "b".repeat(64);
        let cases = [
            // Normal valid document with marks, task list, code block, hardBreak, horizontalRule, images
            serde_json::json!({
                "type": "doc",
                "content": [
                    { "type": "heading", "attrs": { "level": 2 }, "content": [{ "type": "text", "text": "제목", "marks": [{ "type": "bold" }, { "type": "textStyle", "attrs": { "color": "#1a73e8" } }] }] },
                    { "type": "paragraph", "content": [{ "type": "text", "text": "본문", "marks": [{ "type": "link", "attrs": { "href": "https://shrimpdev.win" } }] }, { "type": "hardBreak" }, { "type": "text", "text": "줄바꿈" }] },
                    { "type": "codeBlock", "content": [{ "type": "text", "text": "fn main() {}" }] },
                    { "type": "taskList", "content": [{ "type": "taskItem", "attrs": { "checked": true }, "content": [{ "type": "paragraph", "content": [{ "type": "text", "text": "할 일" }] }, { "type": "image", "attrs": { "src": format!("http://mmblob.localhost/orig/{h1}") } }] }] },
                    { "type": "horizontalRule" },
                    { "type": "image", "attrs": { "src": format!("http://mmblob.localhost/preview/{h2}"), "alt": "img" } }
                ]
            }).to_string(),
            // Reversed key order: content and attrs before type
            format!(r#"{{"content":[{{"attrs":{{"src":"http://mmblob.localhost/orig/{h1}"}},"type":"image"}},{{"content":[{{"text":"ok","type":"text"}}],"type":"paragraph"}}],"type":"doc"}}"#),
            // Leaf node with empty content array
            format!(r#"{{"type":"doc","content":[{{"type":"image","content":[],"attrs":{{"src":"http://mmblob.localhost/orig/{h1}"}}}}]}}"#),
            // Duplicate keys (last-wins DOM fallback)
            format!(r#"{{"type":"doc","content":[{{"type":"image","attrs":{{"src":"http://mmblob.localhost/orig/{h1}"}}}}],"content":[{{"type":"paragraph"}}]}}"#),
            format!(r#"{{"type":"doc","content":[{{"type":"paragraph","content":[{{"type":"text","text":"x"}}]}}],"type":"doc"}}"#),
            // Invalid cases
            "{}".into(),
            "[]".into(),
            r#"{"type":"paragraph"}"#.into(),
            r#"{"type":"doc","content":[]}"#.into(),
            r#"{"type":"doc","content":[{"type":"doc","content":[{"type":"paragraph"}]}]}"#.into(),
            r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":""}]}]}"#.into(),
            r#"{"type":"doc","content":[{"type":"paragraph","attrs":null}]}"#.into(),
            r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"x","marks":[{"type":"evil"}]}]}]}"#.into(),
            r#"{"type":"doc","content":[{"type":"listItem","content":[{"type":"paragraph"}]}]}"#.into(),
            r#"{"type":"doc","content":[{"type":"bulletList","content":[{"type":"listItem","content":[{"type":"horizontalRule"}]}]}]}"#.into(),
            format!(r#"{{"type":"doc","content":[{{"type":"image","attrs":{{"src":"http://mmblob.localhost/orig/{h1}"}},"content":[{{"type":"paragraph"}}]}}]}}"#),
            r#"{"type":"doc","content":[{"type":"image","attrs":{"src":"https://evil.example/a.png"}}]}"#.into(),
            r#"{"type":"doc","content":[{"type":"paragraph"}]} trailing"#.into(),
        ];
        for (idx, doc) in cases.iter().enumerate() {
            let expected = document_images_dom(doc);
            let actual = document_images(doc);
            match (&expected, &actual) {
                (Ok(e), Ok(a)) => assert_eq!(a, e, "case {idx}: {doc}"),
                (Err(_), Err(_)) => {}
                _ => panic!("case {idx} mismatch: expected={expected:?}, actual={actual:?}, doc={doc}"),
            }
        }
    }

    #[test]
    fn manifest_allocations_stop_at_array_and_serialized_byte_budgets() {
        #[derive(Deserialize)]
        struct Items {
            #[serde(deserialize_with = "deserialize_manifest_items")]
            items: Vec<u8>,
        }
        let exact = format!("{{\"items\":[{}]}}", vec!["0"; MAX_MANIFEST_ITEMS].join(","));
        assert_eq!(serde_json::from_str::<Items>(&exact).unwrap().items.len(), MAX_MANIFEST_ITEMS);
        let too_many = format!("{{\"items\":[{}]}}", vec!["0"; MAX_MANIFEST_ITEMS + 1].join(","));
        assert!(serde_json::from_str::<Items>(&too_many).is_err());
        #[derive(Deserialize)]
        struct References {
            #[serde(deserialize_with = "deserialize_image_references")]
            images: Vec<String>,
        }
        let hash = format!("\"{}\"", "a".repeat(64));
        let exact = format!("{{\"images\":[{}]}}", vec![hash.as_str(); 4096].join(","));
        assert_eq!(serde_json::from_str::<References>(&exact).unwrap().images.len(), 4096);
        let too_many = format!("{{\"images\":[{}]}}", vec![hash.as_str(); 4097].join(","));
        assert!(serde_json::from_str::<References>(&too_many).is_err());
        assert!(serde_json::from_str::<References>(r#"{"images":[""]}"#).is_err());
        let mut writer = LimitedWriter { bytes: Vec::new(), limit: 8 };
        writer.write_all(&[0; 8]).unwrap();
        assert!(writer.write_all(&[1]).is_err());
        assert_eq!(writer.bytes.len(), 8);
        let mut escaped = LimitedWriter { bytes: Vec::new(), limit: 5 };
        assert!(serde_json::to_writer(&mut escaped, "\n\n").is_err(), "JSON escaping must obey the output budget too");
        assert!(escaped.bytes.len() <= 5);
    }

    #[test]
    fn export_preflight_counts_utf8_bodies_and_references_before_loading() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE notes(id, deleted_at, doc, content_text, content_md, title, color, bg_hash, bg_choices);
            CREATE TABLE clips(pinned, kind, text, html, blob_hash);
            CREATE TABLE note_blobs(note_id, blob_hash);
            INSERT INTO notes VALUES(1, NULL, '한', '글', '', '', '', NULL, '[]');
            INSERT INTO note_blobs VALUES(1, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');").unwrap();
        assert!(preflight_export_limits(&conn, 1, 72).is_ok());
        assert!(preflight_export_limits(&conn, 1, 71).is_err(), "Unicode byte lengths and image references count toward the source budget");
        conn.execute("INSERT INTO clips VALUES(1, '', 'x', NULL, NULL)", []).unwrap();
        assert!(preflight_export_limits(&conn, 1, 73).is_err());
        assert!(preflight_export_limits(&conn, 2, 73).is_ok());
    }

    #[test]
    fn malformed_manifest_is_rejected_before_database_changes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("malformed.zip");
        let mut z = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
        z.start_file("manifest.json", SimpleFileOptions::default()).unwrap();
        let manifest = serde_json::json!({
            "format":FORMAT,"version":1,"appVersion":"test","exportedAt":1,
            "notes":[{"title":"bad","color":"blue","doc":"{\"type\":\"doc\",\"content\":false}",
                "contentText":"","contentMd":"","createdAt":1,"updatedAt":1,"images":[]}],"clips":[]
        });
        z.write_all(manifest.to_string().as_bytes()).unwrap();
        z.finish().unwrap();
        let mut conn = Connection::open_in_memory().unwrap();
        migrations::run(&mut conn).unwrap();
        let paths = AppPaths::at(dir.path().join("target"));
        paths.ensure().unwrap();
        assert!(import(&mut conn, &BlobStore::new(&paths), &path, 2).is_err());
        assert_eq!(conn.query_row("SELECT count(*) FROM notes", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        assert_eq!(std::fs::read_dir(&paths.blobs).unwrap().count(), 0);
    }

    #[test]
    fn malformed_or_oversized_random_pool_is_rejected_before_import_mutations() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::at(dir.path().join("target")); paths.ensure().unwrap();
        let store = BlobStore::new(&paths);
        let mut conn = Connection::open_in_memory().unwrap(); migrations::run(&mut conn).unwrap();
        let selected = "a".repeat(64);
        for (index, choices) in [
            vec!["../invalid".into()],
            vec!["b".repeat(64)], // Selected image is outside this pool.
            vec![selected.clone(); notes::MAX_BG_CHOICES + 1],
        ].into_iter().enumerate() {
            let path = dir.path().join(format!("invalid-pool-{index}.zip"));
            let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
            zip.start_file("manifest.json", SimpleFileOptions::default()).unwrap();
            let manifest = serde_json::json!({
                "format":FORMAT,"version":1,"appVersion":"test","exportedAt":1,
                "notes":[{"title":"bad","color":"yellow","doc":notes::EMPTY_DOC,
                    "contentText":"","contentMd":"","createdAt":1,"updatedAt":1,"images":[],
                    "background":{"hash":selected,"tint":64,"blur":false,"pos":50},
                    "backgroundChoices":choices}],"clips":[]
            });
            zip.write_all(manifest.to_string().as_bytes()).unwrap();
            zip.finish().unwrap();
            assert!(import(&mut conn, &store, &path, 2).is_err());
            assert!(notes::list(&conn, Filter::All, None, Sort::Created).unwrap().is_empty());
            assert_eq!(std::fs::read_dir(&paths.blobs).unwrap().count(), 0);
        }
    }
}
