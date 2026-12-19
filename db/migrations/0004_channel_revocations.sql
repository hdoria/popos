-- The installation's revocation registry (src/core/postgres/revocations.ts): a file outside its directory and
-- apart from its copies that lists every change that took people out of a channel.

-- One row: the id of the registry this installation records to. Set once, by whoever prepares the
-- installation; a copy carries it, so a registry started over is never taken for the one the copy knew.
CREATE TABLE meta.revocation_registry (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  registry text NOT NULL,
  created_at bigint NOT NULL
);

-- Each change that took people out of a channel, by the id it has in the registry. Written in the same
-- transaction as the change, so a copy holds the ids of exactly the revocations it already reflects;
-- restoring it takes away again those of the registry it doesn't hold. No foreign key: a revocation of a
-- conversation that is gone still counts.
CREATE TABLE channel_revocations (
  id text PRIMARY KEY,
  conversation_id text NOT NULL,
  at bigint NOT NULL
);
