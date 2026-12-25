-- An edit-locked note shows only its title and body until it is unlocked.
ALTER TABLE notes ADD COLUMN edit_locked INTEGER NOT NULL DEFAULT 0 CHECK (edit_locked IN (0, 1));
