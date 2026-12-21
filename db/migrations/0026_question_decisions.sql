-- A DM card keeps its draft until the caller submits or dismisses it.
ALTER TABLE agent_questions
  ADD COLUMN decisions jsonb,
  ADD COLUMN answers jsonb,
  DROP CONSTRAINT agent_questions_status_check,
  ADD CONSTRAINT agent_questions_status_check CHECK (status IN ('open', 'answered', 'declined', 'expired', 'replaced', 'cancelled')),
  ADD CONSTRAINT agent_questions_decisions_check CHECK (jsonb_typeof(decisions) = 'array' AND jsonb_array_length(decisions) BETWEEN 1 AND 4),
  ADD CONSTRAINT agent_questions_answers_check CHECK (answers IS NULL OR (decisions IS NOT NULL AND jsonb_typeof(answers) = 'array' AND jsonb_array_length(answers) = jsonb_array_length(decisions)));
CREATE UNIQUE INDEX agent_questions_by_message ON agent_questions (message_id);
