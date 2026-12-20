-- A person's message sent with an id of the page's own (clientId, src/core/postgres/message-receipts.ts): a page that
-- lost the answer to a send asks again with the same id, and finds the message already written instead of writing it
-- twice. One receipt per person, conversation and id, written in the message's own transaction. It keeps a digest of
-- what was sent (text, thread, mode and attachments as they came), never the text or the bytes: the same id with
-- other content is refused. A message deleted later leaves its receipt without it, so a late retry writes nothing.
CREATE TABLE message_receipts (
  person_id text NOT NULL REFERENCES people (id) ON DELETE CASCADE,
  conversation_id text NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  client_id text NOT NULL CHECK (length(client_id) BETWEEN 1 AND 100),
  message_id text REFERENCES messages (id) ON DELETE SET NULL,
  content_hash text NOT NULL CHECK (length(content_hash) = 64),
  at bigint NOT NULL,
  PRIMARY KEY (person_id, conversation_id, client_id)
);
-- One receipt per message, found from the message when it goes.
CREATE UNIQUE INDEX message_receipts_by_message ON message_receipts (message_id);
