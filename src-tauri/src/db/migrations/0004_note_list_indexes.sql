-- The previous (deleted_at, visible, updated_at) index cannot provide ordering for
-- the All filter, where visible is unconstrained. These state/order indexes let
-- short LIKE searches stop after one page instead of sorting every matching body.
-- Keep deleted_at as the leading key so a newly migrated DB without ANALYZE
-- statistics chooses these indexes over notes_state's equality-prefix lookup.
CREATE INDEX notes_list_updated ON notes(deleted_at, updated_at DESC, id DESC);
CREATE INDEX notes_list_created ON notes(deleted_at, created_at DESC, id DESC);
CREATE INDEX notes_list_color ON notes(deleted_at, color, updated_at DESC, id DESC);
