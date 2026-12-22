-- Suspended accounts (PostgresAdministration.suspendPerson, docs/postgres-suspension.md): the person loses all access
-- and keeps everything that is theirs, until someone reactivates the account. Only adds columns and an
-- index: with no one suspended, everything reads exactly as before.

ALTER TABLE people
  ADD COLUMN suspended_at bigint,
  -- When the account was last reactivated: a pairing code made before then never opens it (PostgresPeople.deviceKey).
  ADD COLUMN reactivated_at bigint;

-- Whether this person has access at all, neither removed nor suspended. Every check of who may do something reads this
-- one column (docs/adr/0009-conta-suspensa.md); test/postgres-active-reads.test.ts refuses one that reads removed_at.
ALTER TABLE people ADD COLUMN active boolean NOT NULL GENERATED ALWAYS AS (removed_at IS NULL AND suspended_at IS NULL) STORED;

ALTER TABLE people
  ADD CONSTRAINT people_owner_never_suspended CHECK (suspended_at IS NULL OR role <> 'owner'),
  -- Someone removed is only removed: erasing them and the lists of who left never meet a suspension.
  ADD CONSTRAINT people_suspended_or_removed CHECK (suspended_at IS NULL OR removed_at IS NULL);

-- Where someone without access wrote, for the names each reader still needs (src/core/postgres/former-names.ts).
CREATE INDEX messages_by_person ON messages (author_id, conversation_id, at) WHERE author_kind = 'person';
