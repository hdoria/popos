-- An agent proposes a routine of whoever asked it, in their conversation with it (src/shared/tool-approvals.ts): its
-- args are the name, the request and the schedule, as the person reads them before deciding.
ALTER TABLE tool_approvals DROP CONSTRAINT tool_approvals_tool_check;
ALTER TABLE tool_approvals ADD CONSTRAINT tool_approvals_tool_check CHECK (tool IN ('create_channel', 'create_task', 'create_routine', 'service_propose'));

-- Receipts store the operation name only, never the routine.
ALTER TABLE reply_receipts DROP CONSTRAINT reply_receipts_tool_check;
ALTER TABLE reply_receipts ADD CONSTRAINT reply_receipts_tool_check CHECK (tool IN (
  'create_channel', 'create_task', 'create_routine', 'ask_question', 'wiki_index', 'wiki_search', 'wiki_read',
  'docs_list', 'docs_search', 'docs_read', 'list_skills', 'read_skill', 'search_memories',
  'search_threads', 'read_thread', 'service_tools', 'service_read', 'service_propose'
));
