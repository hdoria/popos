-- Keep the original removal time and the name used in shared history.
ALTER TABLE people
  ADD COLUMN purged_at bigint,
  ADD CONSTRAINT people_purge_requires_removal CHECK (purged_at IS NULL OR removed_at IS NOT NULL);
