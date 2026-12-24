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

-- The last message the AI service read for a private conversation's summary. None: written by hand.
ALTER TABLE conversations
  ADD COLUMN summary_through bigint,
  ADD CONSTRAINT conversations_summary_through CHECK (summary_through IS NULL OR summary IS NOT NULL);

-- Nothing says who wrote the summaries from before this. They count as the AI service's, made of all that was there
-- when they were saved: better to lose one written by hand than to leave in one the words someone took back.
UPDATE conversations c
   SET summary_through = (SELECT max(m.seq) FROM messages m WHERE m.conversation_id = c.id AND m.thread_id IS NULL AND m.at <= c.summary_at)
 WHERE c.summary <> '';

-- What a deletion clears besides the message: the question an agent asked about it, closed by then, and the digest of
-- what was sent. An edit clears the digest too, since it is of the old words.
ALTER TABLE agent_questions
  DROP CONSTRAINT agent_questions_question_check,
  ADD CONSTRAINT agent_questions_question_check CHECK (length(question) BETWEEN 1 AND 300 OR (question = '' AND status = 'cancelled'));
ALTER TABLE message_receipts ALTER COLUMN content_hash DROP NOT NULL;
