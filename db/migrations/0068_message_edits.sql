-- A message its author edited or deleted (src/core/postgres/message-edits.ts, docs/postgres-message-edits.md). A deleted
-- one keeps its row: its thread, the answers to it and its place in the conversation hang from it. Its words are gone,
-- and its files with them.
ALTER TABLE messages
  ADD COLUMN edited_at bigint,
  ADD COLUMN deleted_at bigint,
  ADD CONSTRAINT messages_deleted CHECK (deleted_at IS NULL OR (text = '' AND edited_at IS NULL));
