CREATE TABLE clips (
  id            INTEGER PRIMARY KEY,
  kind          TEXT    NOT NULL CHECK (kind IN ('text','link','email','color','code','image','files')),
  text          TEXT,
  html          TEXT,
  blob_hash     TEXT,
  width         INTEGER,
  height        INTEGER,
  is_capture    INTEGER NOT NULL DEFAULT 0,
  origin_url    TEXT,
  origin_path   TEXT,
  ocr_text      TEXT,
  byte_size     INTEGER NOT NULL,
  hash          TEXT    NOT NULL UNIQUE,
  source_exe    TEXT,
  source_title  TEXT,
  pinned        INTEGER NOT NULL DEFAULT 0,
  pin_order     REAL,
  copy_count    INTEGER NOT NULL DEFAULT 1,
  use_count     INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER NOT NULL
);
CREATE INDEX clips_recent ON clips(pinned DESC, last_used_at DESC);
CREATE INDEX clips_kind   ON clips(kind, last_used_at DESC);
CREATE INDEX clips_blob   ON clips(blob_hash) WHERE blob_hash IS NOT NULL;

CREATE VIRTUAL TABLE clips_fts USING fts5(
  text, ocr_text, content='clips', content_rowid='id', tokenize='trigram'
);
CREATE TRIGGER clips_ai AFTER INSERT ON clips BEGIN
  INSERT INTO clips_fts(rowid, text, ocr_text) VALUES (new.id, new.text, new.ocr_text);
END;
CREATE TRIGGER clips_ad AFTER DELETE ON clips BEGIN
  INSERT INTO clips_fts(clips_fts, rowid, text, ocr_text) VALUES ('delete', old.id, old.text, old.ocr_text);
END;
CREATE TRIGGER clips_au AFTER UPDATE OF text, ocr_text ON clips BEGIN
  INSERT INTO clips_fts(clips_fts, rowid, text, ocr_text) VALUES ('delete', old.id, old.text, old.ocr_text);
  INSERT INTO clips_fts(rowid, text, ocr_text) VALUES (new.id, new.text, new.ocr_text);
END;

CREATE TABLE notes (
  id            INTEGER PRIMARY KEY,
  doc           TEXT    NOT NULL,
  content_text  TEXT    NOT NULL,
  color         TEXT    NOT NULL DEFAULT 'yellow',
  x             INTEGER,
  y             INTEGER,
  w             INTEGER NOT NULL DEFAULT 260,
  h             INTEGER NOT NULL DEFAULT 240,
  monitor       TEXT,
  always_on_top INTEGER NOT NULL DEFAULT 0,
  visible       INTEGER NOT NULL DEFAULT 1,
  z             INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  deleted_at    INTEGER
);
CREATE INDEX notes_state ON notes(deleted_at, visible, updated_at DESC);

CREATE VIRTUAL TABLE notes_fts USING fts5(
  content_text, content='notes', content_rowid='id', tokenize='trigram'
);
CREATE TRIGGER notes_ai AFTER INSERT ON notes BEGIN
  INSERT INTO notes_fts(rowid, content_text) VALUES (new.id, new.content_text);
END;
CREATE TRIGGER notes_ad AFTER DELETE ON notes BEGIN
  INSERT INTO notes_fts(notes_fts, rowid, content_text) VALUES ('delete', old.id, old.content_text);
END;
CREATE TRIGGER notes_au AFTER UPDATE OF content_text ON notes BEGIN
  INSERT INTO notes_fts(notes_fts, rowid, content_text) VALUES ('delete', old.id, old.content_text);
  INSERT INTO notes_fts(rowid, content_text) VALUES (new.id, new.content_text);
END;

CREATE TABLE note_blobs (
  note_id   INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  blob_hash TEXT    NOT NULL,
  PRIMARY KEY (note_id, blob_hash)
);
CREATE INDEX note_blobs_hash ON note_blobs(blob_hash);

CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
