-- Include the final display-order key so equal timestamps need no extra sort.
DROP INDEX clips_recent;
CREATE INDEX clips_recent ON clips(pinned DESC, last_used_at DESC, id DESC);
