-- A channel may also have the AI choose which of its agents answers a message that mentions no one
-- (src/core/postgres/agent-choice.ts, docs/postgres-agents.md).
ALTER TABLE conversations
  DROP CONSTRAINT conversations_answers_check,
  ADD CONSTRAINT conversations_answers_check CHECK (answers IS NULL OR (kind = 'channel' AND NOT pair AND answers IN ('mention', 'lead', 'auto')));

-- 'choosing': which agent is not known yet, and the row holds one of those it is chosen among. 'auto': the one chosen,
-- and in a few words why, for everyone who reads its answer.
ALTER TABLE agent_replies
  ADD COLUMN picked_why text,
  DROP CONSTRAINT agent_replies_picked_check,
  ADD CONSTRAINT agent_replies_picked_check CHECK (picked IN ('lead', 'auto', 'choosing')),
  ADD CONSTRAINT agent_replies_picked_why_check CHECK (picked_why IS NULL OR (picked IS NOT NULL AND picked = 'auto' AND length(picked_why) BETWEEN 1 AND 120));
ALTER TABLE messages
  ADD COLUMN picked_why text,
  DROP CONSTRAINT messages_picked_check,
  ADD CONSTRAINT messages_picked_check CHECK (picked IS NULL OR (author_kind = 'agent' AND picked IN ('lead', 'auto'))),
  ADD CONSTRAINT messages_picked_why_check CHECK (picked_why IS NULL OR (picked IS NOT NULL AND picked = 'auto' AND length(picked_why) BETWEEN 1 AND 120));

-- Choosing is one more use of the AI service outside an agent's answer.
ALTER TABLE ai_usage
  DROP CONSTRAINT ai_usage_purpose_check,
  ADD CONSTRAINT ai_usage_purpose_check CHECK (purpose IN ('channel-summary', 'dm-summary', 'thread-summary', 'wiki', 'document-question', 'document-catalogue', 'agent-draft', 'agent-choice'));

-- What a page follows of a conversation's replies, and what keeps its lead or that choice from answering there.
CREATE INDEX agent_replies_conversation ON agent_replies (conversation_id, created_at);
