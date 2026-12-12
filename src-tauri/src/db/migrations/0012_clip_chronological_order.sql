-- Pinning protects an item; it does not move it ahead of newer history/search results.
DROP INDEX clips_recent;
CREATE INDEX clips_recent ON clips(last_used_at DESC, id DESC);

-- Keep pinned-only browsing ordered without scanning every unpinned history row.
-- This index stores only pinned rows rather than duplicating the whole history index.
CREATE INDEX clips_pinned_recent ON clips(last_used_at DESC, id DESC) WHERE pinned = 1;
