ALTER TABLE notes ADD COLUMN bg_choices TEXT NOT NULL DEFAULT '[]';
UPDATE notes SET bg_choices = json_array(bg_hash) WHERE bg_hash IS NOT NULL;
