-- Signing in with a code sent by email (docs/adr/0013).

-- The address each person signs in with: only one they proved to read. Lowercase ASCII, so one mailbox is one row.
CREATE TABLE person_emails (
  person_id text PRIMARY KEY REFERENCES people (id),
  email text NOT NULL UNIQUE CHECK (length(email) BETWEEN 3 AND 254 AND email = lower(email)),
  confirmed_at bigint NOT NULL
);

-- Whom an invite is for, when whoever made it said so. Whoever reads that mailbox accepts it with a code.
ALTER TABLE invites ADD COLUMN email text CHECK (length(email) BETWEEN 3 AND 254 AND email = lower(email));
CREATE INDEX invites_pending_by_email ON invites (email) WHERE email IS NOT NULL AND used_at IS NULL AND revoked_at IS NULL;

-- A code someone asked for. The id is the hash of a secret only the browser or app that asked holds; the code itself is
-- kept as an HMAC under the server's own key, since six digits behind a plain hash are read from a dump in a moment.
-- The row goes when the code is used, replaced, tried too often or late.
CREATE TABLE email_codes (
  id text PRIMARY KEY,
  purpose text NOT NULL CHECK (purpose IN ('sign-in', 'confirm')),
  email text NOT NULL CHECK (length(email) BETWEEN 3 AND 254),
  person_id text REFERENCES people (id),
  code_hash text NOT NULL,
  lang text NOT NULL,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL,
  -- The code was right and an invite waits for this address: only the name is missing.
  proven_at bigint,
  -- The last try to send it failed. Said only to who confirms their own address, already signed in.
  unsent boolean NOT NULL DEFAULT false,
  CHECK ((purpose = 'confirm') = (person_id IS NOT NULL)),
  CHECK (expires_at > created_at)
);
CREATE INDEX email_codes_by_expiry ON email_codes (expires_at);
CREATE INDEX email_codes_by_person ON email_codes (person_id) WHERE person_id IS NOT NULL;

-- Messages on their way to the SMTP server. What they say is sealed under the server's own key, and the row goes as soon
-- as the message is sent, given up or late, or its code is gone.
CREATE TABLE email_outbox (
  id text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('sign-in', 'confirm', 'changed')),
  email text NOT NULL CHECK (length(email) BETWEEN 3 AND 254),
  person_id text REFERENCES people (id),
  code_id text REFERENCES email_codes (id) ON DELETE CASCADE,
  lang text NOT NULL,
  sealed text NOT NULL,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_at bigint NOT NULL,
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL,
  CHECK ((kind = 'changed') = (code_id IS NULL))
);
CREATE INDEX email_outbox_next ON email_outbox (next_at);
CREATE INDEX email_outbox_by_code ON email_outbox (code_id) WHERE code_id IS NOT NULL;

-- A browser an account signed in from by email: what it asks for counts apart from strangers. The id is the hash of a
-- secret only that browser holds, which opens nothing. The row goes when someone disconnects that device from another
-- one, and when the person is suspended or removed.
CREATE TABLE known_browsers (
  id text PRIMARY KEY,
  person_id text NOT NULL REFERENCES people (id),
  key_hash text NOT NULL,
  created_at bigint NOT NULL
);
CREATE INDEX known_browsers_by_person ON known_browsers (person_id);

-- How often codes were asked for and sent, by address, network and in all. The key is an HMAC: it names no one.
CREATE TABLE email_limits (
  key text PRIMARY KEY,
  since bigint NOT NULL,
  n integer NOT NULL CHECK (n > 0)
);
CREATE INDEX email_limits_since ON email_limits (since);
