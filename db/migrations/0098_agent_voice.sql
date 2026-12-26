-- Voice calls between a person and an agent, in their DM (docs/adr/0019-voz-dos-agentes.md).

-- A message that was said out loud: it is a message like any other, and this says so. The same line told twice is one
-- message. The call isn't referenced: its row goes when its room does, and the message stays.
CREATE TABLE spoken_lines (
  message_id text PRIMARY KEY REFERENCES messages (id) ON DELETE CASCADE,
  call_id text NOT NULL,
  by_agent boolean NOT NULL,
  -- Since the call's room was made. Empty until the voice service tells of a line that work was asked with.
  start_ms integer CHECK (start_ms >= 0),
  UNIQUE (call_id, by_agent, start_ms)
);

-- What someone asked for in a call, until the agent said there how it ended. The reply is an ordinary one.
CREATE TABLE call_asks (
  reply_id text PRIMARY KEY REFERENCES agent_replies (id) ON DELETE CASCADE,
  call_id text NOT NULL REFERENCES calls (id) ON DELETE CASCADE
);
CREATE INDEX call_asks_by_call ON call_asks (call_id);

-- An agent's spoken answers count for whoever is in the call.
ALTER TABLE ai_usage
  DROP CONSTRAINT ai_usage_purpose_check,
  ADD CONSTRAINT ai_usage_purpose_check CHECK (purpose IN ('channel-summary', 'dm-summary', 'thread-summary', 'wiki', 'document-question', 'document-catalogue', 'agent-draft', 'agent-choice', 'call-reply'));
