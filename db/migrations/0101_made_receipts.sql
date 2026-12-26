-- What a person asked to have made, with an id of the page's or the app's own (clientId, src/core/postgres/made-once.ts):
-- whoever lost the answer asks again with the same id, and hears what the first request made instead of making it twice.
-- message_receipts (0007) does this for messages, and each of its rows belongs to a conversation, which an import has not.
-- One receipt per person, method and id, written in the transaction that makes the things. `made`: their ids, in order,
-- and never a name or a text of what was sent, of which it keeps only a digest: the same id with other content is
-- refused. It goes a week later.
CREATE TABLE made_receipts (
  person_id text NOT NULL REFERENCES people (id) ON DELETE CASCADE,
  method text NOT NULL CHECK (length(method) BETWEEN 1 AND 100),
  client_id text NOT NULL CHECK (length(client_id) BETWEEN 1 AND 100),
  content_hash text NOT NULL CHECK (length(content_hash) = 64),
  made text[] NOT NULL DEFAULT '{}',
  at bigint NOT NULL,
  PRIMARY KEY (person_id, method, client_id)
);
