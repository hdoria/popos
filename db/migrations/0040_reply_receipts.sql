-- One service result per round of a reply attempt. A missing total is unknown.
-- No request, output, arguments, reasoning or provider identifiers.
CREATE TABLE reply_receipts (
  reply_id text NOT NULL REFERENCES agent_replies (id) ON DELETE CASCADE,
  round integer NOT NULL CHECK (round >= 1),
  model text NOT NULL CHECK (model ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$'),
  tokens integer CHECK (tokens >= 0),
  ms bigint NOT NULL CHECK (ms >= 0),
  tool text CHECK (tool IN ('create_channel', 'ask_question', 'wiki_index', 'wiki_search', 'wiki_read', 'docs_list', 'docs_search', 'docs_read')),
  status text NOT NULL CHECK (status IN ('ok', 'failed')),
  PRIMARY KEY (reply_id, round)
);

CREATE INDEX agent_replies_finished ON agent_replies (finished_at) WHERE finished_at IS NOT NULL;
CREATE INDEX agent_replies_answer ON agent_replies (answer_id) WHERE answer_id IS NOT NULL;
