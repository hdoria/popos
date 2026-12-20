-- Tools an agent may propose on PostgreSQL and the decision of whoever asked (src/core/postgres/tool-approvals.ts,
-- src/shared/tool-approvals.ts). An agent's answer may carry one proposal, never run on its own: only the person whose
-- message called the agent approves or refuses it, and approving runs it in the decision's own transaction.
--
-- One proposal per reply (the unique reply_id), for a tool of a fixed list, with its arguments as the server checked
-- them: never the AI service's words, the agent's instructions or the conversation. `status` is where it ended:
-- done (approved and run, the channel made), refused, expired (decided after expires_at), revoked (whoever asked no
-- longer had what it takes when they approved) or failed (approved, and the channel could not be made under that
-- name). decided_at is when it left pending, decided_by who did it (none when it expired or was revoked).
CREATE TABLE tool_approvals (
  id text PRIMARY KEY,
  reply_id text NOT NULL UNIQUE REFERENCES agent_replies (id) ON DELETE CASCADE,
  agent_id text NOT NULL REFERENCES agents (id),
  conversation_id text NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  requested_by text NOT NULL REFERENCES people (id),
  tool text NOT NULL CHECK (tool IN ('create_channel')),
  args jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'refused', 'expired', 'revoked', 'failed')),
  channel_id text REFERENCES conversations (id) ON DELETE SET NULL,
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL,
  decided_at bigint,
  decided_by text REFERENCES people (id),
  CHECK ((status = 'pending') = (decided_at IS NULL)),
  CHECK (expires_at > created_at)
);
-- A person's proposals in a conversation, as their replies there are read.
CREATE INDEX tool_approvals_by_person ON tool_approvals (requested_by, conversation_id);
