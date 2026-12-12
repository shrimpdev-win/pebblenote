-- 0.2 asks for consent on first run and keeps more history by default (PRD-0.2 C-01, C-03).
-- A database that already holds data belongs to an existing install: it skips the welcome
-- screen and keeps the retention it had (the old defaults, unless the user chose others).
-- A fresh database reaches this migration with no rows, so nothing is inserted.
INSERT OR IGNORE INTO settings(key, value)
  SELECT 'retention_days', '3'
  WHERE EXISTS (SELECT 1 FROM settings) OR EXISTS (SELECT 1 FROM clips) OR EXISTS (SELECT 1 FROM notes);
INSERT OR IGNORE INTO settings(key, value)
  SELECT 'max_items', '100'
  WHERE EXISTS (SELECT 1 FROM settings) OR EXISTS (SELECT 1 FROM clips) OR EXISTS (SELECT 1 FROM notes);
INSERT OR IGNORE INTO settings(key, value)
  SELECT 'onboarding_done', 'true'
  WHERE EXISTS (SELECT 1 FROM settings) OR EXISTS (SELECT 1 FROM clips) OR EXISTS (SELECT 1 FROM notes);
