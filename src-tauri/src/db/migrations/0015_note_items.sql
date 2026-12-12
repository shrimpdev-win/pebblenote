-- Files, folders and shortcuts registered on a note as launchable icons (F4-25).
-- Only the path is kept: the target itself is never copied or moved.
CREATE TABLE note_items (
  id       INTEGER PRIMARY KEY,
  note_id  INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  path     TEXT    NOT NULL,
  label    TEXT    NOT NULL
);
CREATE INDEX note_items_note ON note_items(note_id, position);
