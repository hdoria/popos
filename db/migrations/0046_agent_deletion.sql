-- Keep the author of old messages and receipts. An archived agent still owns
-- its handle. Deletion releases it without removing the unique index.
ALTER TABLE agents
  ADD COLUMN deleted_at bigint,
  ALTER COLUMN handle DROP NOT NULL,
  ADD CONSTRAINT agents_deletion_check CHECK (
    (deleted_at IS NULL AND handle IS NOT NULL) OR
    (deleted_at IS NOT NULL AND archived_at IS NOT NULL AND handle IS NULL AND instructions = '' AND wiki = 'none')
  );

-- An agent created and deleted after the snapshot has no row in that copy.
-- The restore still records its deletion so later copies remember the change.
CREATE TABLE agent_revocations (
  id text PRIMARY KEY,
  agent_id text NOT NULL,
  at bigint NOT NULL
);
