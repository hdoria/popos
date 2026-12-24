-- Drafting an agent from a description of its job is one more use of the AI service outside an agent's answer
-- (src/core/postgres/agent-drafts.ts, docs/postgres-reports.md).
ALTER TABLE ai_usage
  DROP CONSTRAINT ai_usage_purpose_check,
  ADD CONSTRAINT ai_usage_purpose_check CHECK (purpose IN ('channel-summary', 'dm-summary', 'thread-summary', 'wiki', 'document-question', 'document-catalogue', 'agent-draft'));
