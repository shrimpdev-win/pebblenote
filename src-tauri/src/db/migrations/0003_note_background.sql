-- Note background image ("메모 꾸미기"). The image is a blob in the content-addressed store;
-- retention keeps it alive through notes.bg_hash (separate from note_blobs, which is
-- replaced on every content save).
ALTER TABLE notes ADD COLUMN bg_hash TEXT;
-- Strength of the note-colour tint laid over the image, in percent (higher = calmer image).
ALTER TABLE notes ADD COLUMN bg_tint INTEGER NOT NULL DEFAULT 64;
ALTER TABLE notes ADD COLUMN bg_blur INTEGER NOT NULL DEFAULT 0;
-- Vertical focus of the cover-cropped image, in percent (0 = top, 100 = bottom).
ALTER TABLE notes ADD COLUMN bg_pos INTEGER NOT NULL DEFAULT 50;
CREATE INDEX notes_bg ON notes(bg_hash) WHERE bg_hash IS NOT NULL;
