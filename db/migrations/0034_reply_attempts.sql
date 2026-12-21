-- Existing replies are the first attempts. A retry or continuation follows one reply,
-- without inheriting consent to share files or personal documents.
ALTER TABLE agent_replies
  DROP CONSTRAINT agent_replies_request_id_agent_id_key,
  ADD COLUMN parent_reply_id text UNIQUE REFERENCES agent_replies (id) ON DELETE CASCADE,
  ADD COLUMN truncated boolean NOT NULL DEFAULT false,
  ADD COLUMN retry_note text,
  ADD CONSTRAINT agent_replies_parent_check CHECK (parent_reply_id <> id),
  ADD CONSTRAINT agent_replies_truncated_check CHECK (NOT truncated OR status = 'done'),
  ADD CONSTRAINT agent_replies_retry_note_check CHECK (
    retry_note IS NULL OR (parent_reply_id IS NOT NULL AND length(retry_note) BETWEEN 1 AND 1000)
  ),
  ADD CONSTRAINT agent_replies_sharing_check CHECK (
    parent_reply_id IS NULL OR (NOT shares_files AND NOT shares_personal_docs)
  );

CREATE UNIQUE INDEX agent_replies_first_attempt ON agent_replies (request_id, agent_id) WHERE parent_reply_id IS NULL;
-- Progress and the message FK also look up attempts beyond the first one.
CREATE INDEX agent_replies_request ON agent_replies (request_id);
