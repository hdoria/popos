-- Pictures and files people attach to their messages (src/core/postgres/attachments.ts, attachment-store.ts). The
-- bytes live here, apart from `messages`: reading a conversation reads only the other columns, and the file goes out
-- only through the server's /artifact route, which checks the reader's access again on every request. An attachment
-- is written in its message's transaction and goes with it. The limits are the pilot's (src/shared/message-attachments.ts):
-- at most 6 per message, 5 MiB each.
CREATE TABLE message_attachments (
  id text PRIMARY KEY,
  message_id text NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  ordinal integer NOT NULL CHECK (ordinal BETWEEN 0 AND 5),
  kind text NOT NULL CHECK (kind IN ('image', 'pdf', 'text', 'csv', 'file')),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  mime text NOT NULL,
  size integer NOT NULL CHECK (size BETWEEN 1 AND 5242880),
  data bytea NOT NULL CHECK (octet_length(data) = size),
  created_at bigint NOT NULL
);
-- A message's attachments in the order they were sent; one place each.
CREATE UNIQUE INDEX message_attachments_by_message ON message_attachments (message_id, ordinal);
