-- An agent opens the web pages its person points to (src/core/postgres/web-use.ts, docs/adr/0018-paginas-da-web.md).
-- Off for every agent, the ones already here included, until the owner or an administrator turns it on.
ALTER TABLE agents ADD COLUMN web boolean NOT NULL DEFAULT false;

-- The addresses of the pages read for an answer, as the server opened them, never as the agent says.
ALTER TABLE messages ADD COLUMN web_pages text[];
ALTER TABLE messages ADD CONSTRAINT messages_web_pages_check CHECK (
  web_pages IS NULL OR (author_kind = 'agent' AND cardinality(web_pages) >= 1 AND cardinality(web_pages) <= 12)
);

-- Receipts store the operation name only, never the address.
ALTER TABLE reply_receipts DROP CONSTRAINT reply_receipts_tool_check;
ALTER TABLE reply_receipts ADD CONSTRAINT reply_receipts_tool_check CHECK (tool IN (
  'create_channel', 'create_task', 'create_routine', 'create_wiki_page', 'edit_wiki_page', 'remember', 'ask_question',
  'wiki_index', 'wiki_search', 'wiki_read', 'docs_list', 'docs_search', 'docs_read', 'list_skills', 'read_skill',
  'search_memories', 'search_threads', 'read_thread', 'service_tools', 'service_read', 'service_propose', 'make_file',
  'run_code', 'web_read'
));
