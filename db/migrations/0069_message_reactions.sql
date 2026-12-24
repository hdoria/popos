-- What people answered a message with, instead of writing (src/core/postgres/message-reactions.ts,
-- docs/postgres-message-reactions.md). One of each per person: again is the same as once. They go with the message.
CREATE TABLE message_reactions (
  message_id text NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  person_id text NOT NULL REFERENCES people(id),
  emoji text NOT NULL CHECK (length(emoji) BETWEEN 1 AND 16),
  at bigint NOT NULL,
  PRIMARY KEY (message_id, person_id, emoji)
);

-- Whose names a page still needs once they lost access (former-names.ts).
CREATE INDEX message_reactions_by_person ON message_reactions (person_id);
