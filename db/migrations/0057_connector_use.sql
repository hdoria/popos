-- Agents use the connected services (src/core/postgres/connector-use.ts, docs/adr/0011). A call that changes something
-- in one is a proposal: its args are the connector, the tool as it was offered and the exact arguments.

-- running: approved, with the service now. changed: the service no longer offers the tool as it was asked for, so it
-- did not run. unknown: sent, and nothing says whether it happened; never sent again. reconnected: someone signed in to
-- the service again after it was asked, maybe with another account, so it did not run.
ALTER TABLE tool_approvals DROP CONSTRAINT tool_approvals_tool_check;
ALTER TABLE tool_approvals ADD CONSTRAINT tool_approvals_tool_check CHECK (tool IN ('create_channel', 'service_propose'));
ALTER TABLE tool_approvals DROP CONSTRAINT tool_approvals_status_check;
ALTER TABLE tool_approvals ADD CONSTRAINT tool_approvals_status_check CHECK (status IN (
  'pending', 'done', 'refused', 'expired', 'revoked', 'failed', 'running', 'changed', 'unknown', 'reconnected'
));

-- When a person last signed in to a service: a request holds the sign-in it was asked under. A renewal keeps it.
ALTER TABLE connectors ADD COLUMN signed_in_at bigint NOT NULL DEFAULT 0;

-- Receipts store the operation name only, never the service, its tool or the arguments.
ALTER TABLE reply_receipts DROP CONSTRAINT reply_receipts_tool_check;
ALTER TABLE reply_receipts ADD CONSTRAINT reply_receipts_tool_check CHECK (tool IN (
  'create_channel', 'ask_question', 'wiki_index', 'wiki_search', 'wiki_read',
  'docs_list', 'docs_search', 'docs_read', 'list_skills', 'read_skill', 'search_memories',
  'search_threads', 'read_thread', 'service_tools', 'service_read', 'service_propose'
));
