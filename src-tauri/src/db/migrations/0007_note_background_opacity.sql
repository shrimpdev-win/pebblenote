-- Background opacity is independent of image clarity and the legacy transparency override.
ALTER TABLE notes ADD COLUMN bg_opacity INTEGER NOT NULL DEFAULT 100 CHECK (bg_opacity BETWEEN 0 AND 100);
