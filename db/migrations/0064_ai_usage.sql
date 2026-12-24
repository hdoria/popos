-- What each call to an AI service outside an agent's answer spent: a summary, a page of the wiki, a question about
-- documents or the reading of a file that arrived (src/core/postgres/ai-usage.ts, docs/postgres-reports.md). An
-- agent's answers keep their own receipts (0040). It says who asked and what for, never what was sent or received.
CREATE TABLE ai_usage (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  purpose text NOT NULL CHECK (purpose IN ('channel-summary', 'dm-summary', 'thread-summary', 'wiki', 'document-question', 'document-catalogue')),
  -- Unset once the person's data is deleted. What the installation spent stays.
  person_id text REFERENCES people (id),
  provider text CHECK (provider IN ('openai', 'anthropic', 'gemini', 'openrouter', 'deepseek', 'moonshot', 'zai', 'minimax', 'xai')),
  model text NOT NULL CHECK (model ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$'),
  -- Unset when the service gave no count, as after a timeout: the call may have cost something all the same.
  tokens integer CHECK (tokens >= 0),
  ms bigint NOT NULL CHECK (ms >= 0),
  status text NOT NULL CHECK (status IN ('ok', 'failed')),
  at bigint NOT NULL
);
CREATE INDEX ai_usage_at ON ai_usage (at);
