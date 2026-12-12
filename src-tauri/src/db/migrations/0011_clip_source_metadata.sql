-- Read metadata without fetching large text/HTML payload pages during sparse searches.
-- Keep clips_recent unchanged: it still supplies pinned/recency/id display order.
CREATE INDEX clips_source_metadata ON clips(id, source_title, source_exe, origin_url);
