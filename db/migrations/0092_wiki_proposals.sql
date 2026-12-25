-- An agent proposes a page of the team's wiki, new or with one passage changed (src/core/postgres/wiki-proposals.ts): its
-- args are the title and the text, or the page, the passage, what takes its place and the hash of the page as it was read.
ALTER TABLE tool_approvals DROP CONSTRAINT tool_approvals_tool_check;
ALTER TABLE tool_approvals ADD CONSTRAINT tool_approvals_tool_check CHECK (tool IN (
  'create_channel', 'create_task', 'create_routine', 'create_wiki_page', 'edit_wiki_page', 'remember', 'service_propose'
));

-- Receipts store the operation name only, never the page.
ALTER TABLE reply_receipts DROP CONSTRAINT reply_receipts_tool_check;
ALTER TABLE reply_receipts ADD CONSTRAINT reply_receipts_tool_check CHECK (tool IN (
  'create_channel', 'create_task', 'create_routine', 'create_wiki_page', 'edit_wiki_page', 'remember', 'ask_question',
  'wiki_index', 'wiki_search', 'wiki_read', 'docs_list', 'docs_search', 'docs_read', 'list_skills', 'read_skill',
  'search_memories', 'search_threads', 'read_thread', 'service_tools', 'service_read', 'service_propose', 'make_file'
));
