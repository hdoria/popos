-- What an agent keeps of a conversation once a person there approved it (src/core/postgres/agent-memories.ts).
-- id: the proposal it came from (tool_approvals), so one approval keeps one memory. message_id: what the person had said
-- when the agent proposed it. read_at, read_seq: the moment it is as old as. Only who could read a message of that
-- moment may be told it, so it goes in an answer only while that is everyone who reads the conversation. An edit moves it
-- to then, with no message of its own: read_seq is null.
CREATE TABLE agent_memories (
  id text PRIMARY KEY,
  agent_id text NOT NULL REFERENCES agents (id),
  conversation_id text NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  message_id text NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 500),
  read_at bigint NOT NULL,
  read_seq bigint,
  kept_by text NOT NULL REFERENCES people (id),
  kept_at bigint NOT NULL,
  edited_by text REFERENCES people (id),
  edited_at bigint,
  CHECK ((edited_by IS NULL) = (edited_at IS NULL))
);
CREATE INDEX agent_memories_by_agent ON agent_memories (agent_id, conversation_id);
CREATE INDEX agent_memories_by_conversation ON agent_memories (conversation_id);
CREATE INDEX agent_memories_by_message ON agent_memories (message_id);

-- The proposal's args are the text, as the person reads it before deciding.
ALTER TABLE tool_approvals DROP CONSTRAINT tool_approvals_tool_check;
ALTER TABLE tool_approvals ADD CONSTRAINT tool_approvals_tool_check CHECK (tool IN ('create_channel', 'create_task', 'create_routine', 'remember', 'service_propose'));

-- Receipts store the operation name only, never the memory.
ALTER TABLE reply_receipts DROP CONSTRAINT reply_receipts_tool_check;
ALTER TABLE reply_receipts ADD CONSTRAINT reply_receipts_tool_check CHECK (tool IN (
  'create_channel', 'create_task', 'create_routine', 'remember', 'ask_question', 'wiki_index', 'wiki_search', 'wiki_read',
  'docs_list', 'docs_search', 'docs_read', 'list_skills', 'read_skill', 'search_memories',
  'search_threads', 'read_thread', 'service_tools', 'service_read', 'service_propose', 'make_file'
));
