ALTER TABLE notes ADD COLUMN bg_transparent INTEGER NOT NULL DEFAULT 0 CHECK (bg_transparent IN (0, 1));
