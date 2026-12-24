-- What a person has to read in "For you" (src/core/postgres/notices.ts, docs/postgres-notices.md): a message of a
-- channel that calls them by name, or an answer in a thread they follow. Written with the message. Read, it stays:
-- whoever was called in a thread goes on following it.
CREATE TABLE message_notices (
  person_id text NOT NULL REFERENCES people (id),
  message_id text NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  why text NOT NULL CHECK (why IN ('mention', 'reply')),
  read_at bigint,
  PRIMARY KEY (person_id, message_id)
);
CREATE INDEX message_notices_by_message ON message_notices (message_id);
CREATE INDEX message_notices_unread ON message_notices (person_id) WHERE read_at IS NULL;
