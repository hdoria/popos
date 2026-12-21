-- A person's devices on PostgreSQL (src/core/postgres/devices.ts, docs/postgres-devices.md): a key its person
-- disconnected (removeDevice) leaves person_keys and is kept here by its hash, in the same transaction, so its
-- browser reads "signed out" instead of counting as a guess at sign-in, as the SQLite core's removed_keys does. The
-- key itself is never stored, here or in person_keys. Kept when the person is removed, like their keys.
CREATE TABLE revoked_keys (
  hash text PRIMARY KEY,
  person_id text NOT NULL REFERENCES people (id),
  revoked_at bigint NOT NULL
);
