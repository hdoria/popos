-- What talking in a conversation needs beyond the first schema: the order messages were written in, and what
-- each person has not read yet.

-- Messages written in the same millisecond keep the order they were written in, as SQLite's rowid keeps it:
-- openings sort by (at, seq). Rows already here are numbered in the order the table holds them.
ALTER TABLE messages ADD COLUMN seq bigint GENERATED ALWAYS AS IDENTITY;

-- A row for each message a person has not read, as SQLite's unread table keeps it: written with the message
-- for whoever reads the conversation, but its author and anyone who had it open; marking the conversation
-- read deletes that person's rows there. A conversation's unread count is its number of rows.
CREATE TABLE unread (
  person_id text NOT NULL REFERENCES people (id),
  message_id text NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  PRIMARY KEY (person_id, message_id)
);
CREATE INDEX unread_by_message ON unread (message_id);
