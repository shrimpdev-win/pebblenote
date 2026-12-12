-- Recopying or pasting an existing clip must not move it: display order is first-capture time.
-- last_used_at keeps driving retention only.
DROP INDEX clips_recent;
CREATE INDEX clips_recent ON clips(created_at DESC, id DESC);

DROP INDEX clips_pinned_recent;
CREATE INDEX clips_pinned_recent ON clips(created_at DESC, id DESC) WHERE pinned = 1;
