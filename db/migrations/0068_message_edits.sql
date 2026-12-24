-- A message its author edited or deleted (src/core/postgres/message-edits.ts, docs/postgres-message-edits.md). A deleted
-- one keeps its row: its thread, the answers to it and its place in the conversation hang from it. Its words are gone,
-- and its files with them.
-- sent_with_handles: whether it named an agent when it was sent, kept from its first edit on. The agents it calls are
-- chosen then, and an edit chooses none.
ALTER TABLE messages
  ADD COLUMN edited_at bigint,
  ADD COLUMN deleted_at bigint,
  ADD COLUMN sent_with_handles boolean,
  ADD CONSTRAINT messages_deleted CHECK (deleted_at IS NULL OR (text = '' AND edited_at IS NULL));

-- The last message the AI service read for a private conversation's summary. None: written by hand, or made before this.
ALTER TABLE conversations
  ADD COLUMN summary_through bigint,
  ADD CONSTRAINT conversations_summary_through CHECK (summary_through IS NULL OR summary IS NOT NULL);
