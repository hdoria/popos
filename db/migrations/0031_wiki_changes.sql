-- A proposal keeps the hash of each page it read (null for a new page). When accepted, it records
-- the resulting wiki_versions ids. Those versions already hold the text needed to undo the package.
CREATE TABLE wiki_changes (
  id text PRIMARY KEY,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  at bigint NOT NULL,
  proposed_by text NOT NULL REFERENCES people (id),
  source_id text REFERENCES wiki_sources (id) ON DELETE SET NULL,
  state text NOT NULL CHECK (state IN ('pending', 'conflict', 'applied', 'refused', 'undone')),
  ops jsonb NOT NULL CHECK (jsonb_typeof(ops) = 'array' AND jsonb_array_length(ops) BETWEEN 1 AND 32),
  base jsonb NOT NULL CHECK (jsonb_typeof(base) = 'object'),
  reason text CHECK (length(reason) <= 2000),
  versions jsonb CHECK (jsonb_typeof(versions) = 'object'),
  decided_at bigint,
  decided_by text REFERENCES people (id),
  CONSTRAINT wiki_changes_decision CHECK ((state IN ('pending', 'conflict')) = (decided_at IS NULL)),
  CONSTRAINT wiki_changes_applied CHECK ((state IN ('applied', 'undone')) = (versions IS NOT NULL))
);
CREATE INDEX wiki_changes_by_time ON wiki_changes (at, seq);
CREATE INDEX wiki_changes_by_state ON wiki_changes (state, at, seq);
CREATE INDEX wiki_changes_by_source ON wiki_changes (source_id);
