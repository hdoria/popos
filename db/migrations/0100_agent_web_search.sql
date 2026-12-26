-- An agent searches the web (src/core/postgres/web-search.ts, docs/adr/0018-paginas-da-web.md) with the installation's
-- own key at the service, sealed as the keys of the AI providers are (0055). No row: nobody searches.
CREATE TABLE web_search (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  id text NOT NULL,
  sealed_key text NOT NULL CHECK (length(sealed_key) BETWEEN 1 AND 1024),
  last4 text NOT NULL CHECK (length(last4) = 4),
  status text NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'review')),
  checked_at bigint NOT NULL,
  created_at bigint NOT NULL
);

-- Off for every agent, the ones already here included, and only for one that already opens pages.
ALTER TABLE agents ADD COLUMN web_search boolean NOT NULL DEFAULT false;
ALTER TABLE agents ADD CONSTRAINT agents_web_search_check CHECK (web OR NOT web_search);

-- The person asked for a search with the message, once for the first attempt; and what the answer searched for, word for
-- word, written before it goes out: it went, whatever becomes of the answer.
ALTER TABLE agent_replies ADD COLUMN searches_web boolean NOT NULL DEFAULT false;
ALTER TABLE agent_replies ADD COLUMN web_searches text[];
ALTER TABLE agent_replies ADD CONSTRAINT agent_replies_searches_web_check CHECK (parent_reply_id IS NULL OR NOT searches_web);
ALTER TABLE agent_replies ADD CONSTRAINT agent_replies_web_searches_check CHECK (
  web_searches IS NULL OR (searches_web AND cardinality(web_searches) >= 1 AND cardinality(web_searches) <= 12)
);

-- The same, under the message the reply left, put there by the server.
ALTER TABLE messages ADD COLUMN web_searches text[];
ALTER TABLE messages ADD CONSTRAINT messages_web_searches_check CHECK (
  web_searches IS NULL OR (author_kind = 'agent' AND cardinality(web_searches) >= 1 AND cardinality(web_searches) <= 12)
);

-- Receipts store the operation name only, never what was searched for.
ALTER TABLE reply_receipts DROP CONSTRAINT reply_receipts_tool_check;
ALTER TABLE reply_receipts ADD CONSTRAINT reply_receipts_tool_check CHECK (tool IN (
  'create_channel', 'create_task', 'create_routine', 'create_wiki_page', 'edit_wiki_page', 'create_document', 'remember',
  'ask_question', 'wiki_index', 'wiki_search', 'wiki_read', 'docs_list', 'docs_search', 'docs_read', 'list_skills',
  'read_skill', 'search_memories', 'search_threads', 'read_thread', 'service_tools', 'service_read', 'service_propose',
  'make_file', 'run_code', 'web_read', 'web_search', 'web_open'
));
