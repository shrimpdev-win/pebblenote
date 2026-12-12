-- Notes whose appearance is kept when a bulk "apply to existing notes" runs.
ALTER TABLE notes ADD COLUMN bg_locked INTEGER NOT NULL DEFAULT 0 CHECK (bg_locked IN (0, 1));
