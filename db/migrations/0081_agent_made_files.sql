-- An agent makes a file and attaches it to its answer (src/shared/agent-made-files.ts). The file is an attachment of
-- that message, as a person's are (0008). Receipts store the operation name only, never the file's name.
ALTER TABLE reply_receipts DROP CONSTRAINT reply_receipts_tool_check;
ALTER TABLE reply_receipts ADD CONSTRAINT reply_receipts_tool_check CHECK (tool IN (
  'create_channel', 'create_task', 'create_routine', 'ask_question', 'wiki_index', 'wiki_search', 'wiki_read',
  'docs_list', 'docs_search', 'docs_read', 'list_skills', 'read_skill', 'search_memories',
  'search_threads', 'read_thread', 'service_tools', 'service_read', 'service_propose', 'make_file'
));
