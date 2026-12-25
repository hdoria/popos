-- An agent may run code on its computer while it answers (docs/agent-computers.md).
--
-- Whether the person agreed to send every file of the message, and not only the pictures and PDFs of 0010: only then do
-- they go to the computer. Off for every reply written before.
ALTER TABLE agent_replies ADD COLUMN shares_any_file boolean NOT NULL DEFAULT false;
ALTER TABLE agent_replies ADD CONSTRAINT agent_replies_any_file_check CHECK (shares_files OR NOT shares_any_file);

-- Receipts store the operation name only, never the script or what it wrote.
ALTER TABLE reply_receipts DROP CONSTRAINT reply_receipts_tool_check;
ALTER TABLE reply_receipts ADD CONSTRAINT reply_receipts_tool_check CHECK (tool IN (
  'create_channel', 'create_task', 'create_routine', 'create_wiki_page', 'edit_wiki_page', 'remember', 'ask_question',
  'wiki_index', 'wiki_search', 'wiki_read', 'docs_list', 'docs_search', 'docs_read', 'list_skills', 'read_skill',
  'search_memories', 'search_threads', 'read_thread', 'service_tools', 'service_read', 'service_propose', 'make_file', 'run_code'
));
