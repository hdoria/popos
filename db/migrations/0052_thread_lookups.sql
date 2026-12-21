-- Receipts store the operation name only. Search terms, thread keys and messages stay out.
ALTER TABLE reply_receipts DROP CONSTRAINT reply_receipts_tool_check;
ALTER TABLE reply_receipts ADD CONSTRAINT reply_receipts_tool_check CHECK (tool IN (
  'create_channel', 'ask_question', 'wiki_index', 'wiki_search', 'wiki_read',
  'docs_list', 'docs_search', 'docs_read', 'list_skills', 'read_skill', 'search_memories',
  'search_threads', 'read_thread'
));
