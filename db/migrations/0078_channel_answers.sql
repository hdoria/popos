-- Who answers in a channel when a message mentions no one (src/core/postgres/channel-routing.ts,
-- docs/postgres-agents.md). NULL is what every channel had: only who is mentioned and, for someone alone in the
-- installation, the one agent fixed there. 'mention': only who is mentioned, always. 'lead': that agent, fixed there.
ALTER TABLE conversations
  ADD COLUMN answers text,
  ADD COLUMN lead_agent_id text,
  ADD CONSTRAINT conversations_answers_check CHECK (answers IS NULL OR (kind = 'channel' AND NOT pair AND answers IN ('mention', 'lead'))),
  ADD CONSTRAINT conversations_lead_check CHECK ((answers IS NOT DISTINCT FROM 'lead') = (lead_agent_id IS NOT NULL) AND (lead_agent_id IS NULL OR lead_agent_id = ANY (agent_ids)));

-- Why an agent no one mentioned was the one called, and on its answer, for everyone who reads it.
ALTER TABLE agent_replies ADD COLUMN picked text CONSTRAINT agent_replies_picked_check CHECK (picked IN ('lead'));
ALTER TABLE messages ADD COLUMN picked text CONSTRAINT messages_picked_check CHECK (picked IS NULL OR (author_kind = 'agent' AND picked IN ('lead')));
