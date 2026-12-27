-- Clipboard tags (M:N) for organizing and filtering clipboard history items.
CREATE TABLE tags (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT    NOT NULL UNIQUE COLLATE NOCASE,
    color      TEXT    NOT NULL DEFAULT '#2563eb',
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE clip_tags (
    clip_id    INTEGER NOT NULL REFERENCES clips(id) ON DELETE CASCADE,
    tag_id     INTEGER NOT NULL REFERENCES tags(id)  ON DELETE CASCADE,
    created_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (clip_id, tag_id)
);

CREATE INDEX clip_tags_by_tag ON clip_tags(tag_id, clip_id);
CREATE INDEX tags_order ON tags(sort_order ASC, id ASC);
