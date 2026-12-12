-- Notes attached behind the desktop icons (BK-10). Only meaningful while the note is visible.
ALTER TABLE notes ADD COLUMN desk INTEGER NOT NULL DEFAULT 0 CHECK (desk IN (0, 1));
