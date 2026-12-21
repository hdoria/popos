-- Questions an agent asks in the DM of whoever called it on PostgreSQL (src/core/postgres/agent-questions.ts,
-- src/shared/agent-questions.ts). An agent's answer may ask one, read from its structured call, and written with the
-- agent's message that asks it, in that message's transaction. Only whoever asked answers it, with a message of theirs
-- in that DM, written in the same transaction as the update here and the reply it queues.
--
-- One question per reply (the unique reply_id), and one waiting per person and conversation (the partial unique
-- index): asking another ends the one before as replaced. `status`: open, answered or declined (answer_id is the
-- person's message), expired (past expires_at) or replaced. closed_at is when it left open. Only the question and its
-- choices as the server checked them: never the AI service's other words, the agent's instructions or what was sent.
CREATE TABLE agent_questions (
  id text PRIMARY KEY,
  reply_id text NOT NULL UNIQUE REFERENCES agent_replies (id) ON DELETE CASCADE,
  agent_id text NOT NULL REFERENCES agents (id),
  conversation_id text NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  requested_by text NOT NULL REFERENCES people (id),
  message_id text NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  question text NOT NULL CHECK (length(question) BETWEEN 1 AND 300),
  choices jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(choices) = 'array' AND jsonb_array_length(choices) <= 4),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'declined', 'expired', 'replaced')),
  answer_id text REFERENCES messages (id) ON DELETE SET NULL,
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL,
  closed_at bigint,
  CHECK ((status = 'open') = (closed_at IS NULL)),
  CHECK (status IN ('answered', 'declined') OR answer_id IS NULL),
  CHECK (expires_at > created_at)
);
-- The one question waiting for a person in a conversation.
CREATE UNIQUE INDEX agent_questions_open ON agent_questions (conversation_id, requested_by) WHERE status = 'open';
-- A person's questions in a conversation, as their replies there are read.
CREATE INDEX agent_questions_by_person ON agent_questions (requested_by, conversation_id);
-- The question a message answered, as the next reply reads it.
CREATE INDEX agent_questions_by_answer ON agent_questions (answer_id) WHERE answer_id IS NOT NULL;
