-- The browsers and phones that are told of what arrives while the app is closed (src/core/postgres/push-devices.ts,
-- docs/postgres-push.md). Each one is tied to the key it signed in with: whatever ends the key (signing out, being
-- disconnected or suspended, a restore) ends this with it, in the same transaction. So does removing the person, whose
-- keys stay until their data is erased.
CREATE TABLE push_devices (
  key_hash text PRIMARY KEY REFERENCES person_keys (hash) ON DELETE CASCADE,
  -- Everything, or only what is for the person: turned off, there is no row.
  level text NOT NULL CHECK (level IN ('all', 'mine')),
  lang text NOT NULL,
  -- The address the browser's push service gave it, and what its messages are encrypted for. One browser, one row.
  endpoint text NOT NULL UNIQUE CHECK (length(endpoint) <= 1024),
  p256dh text NOT NULL,
  auth text NOT NULL,
  at bigint NOT NULL
);
