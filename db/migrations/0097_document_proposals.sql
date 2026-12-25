-- An agent proposes a new text file in a folder of Documentos (src/core/postgres/document-proposals.ts): its args are the
-- name, the text, the folder's id and a digest of where that folder was and who read it.
ALTER TABLE tool_approvals DROP CONSTRAINT tool_approvals_tool_check;
ALTER TABLE tool_approvals ADD CONSTRAINT tool_approvals_tool_check CHECK (tool IN (
  'create_channel', 'create_task', 'create_routine', 'create_wiki_page', 'edit_wiki_page', 'create_document', 'remember',
  'service_propose'
));

-- Receipts store the operation name only, never the file.
ALTER TABLE reply_receipts DROP CONSTRAINT reply_receipts_tool_check;
ALTER TABLE reply_receipts ADD CONSTRAINT reply_receipts_tool_check CHECK (tool IN (
  'create_channel', 'create_task', 'create_routine', 'create_wiki_page', 'edit_wiki_page', 'create_document', 'remember',
  'ask_question', 'wiki_index', 'wiki_search', 'wiki_read', 'docs_list', 'docs_search', 'docs_read', 'list_skills',
  'read_skill', 'search_memories', 'search_threads', 'read_thread', 'service_tools', 'service_read', 'service_propose',
  'make_file', 'run_code', 'web_read'
));
