-- Notes are scoped to one person. Only a private conversation can retain a summary.
CREATE TABLE personal_memories (
  id text PRIMARY KEY,
  owner text NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 5000),
  forgotten boolean NOT NULL DEFAULT false,
  reason text CHECK (length(reason) <= 500),
  created_at bigint NOT NULL,
  confirmed_at bigint NOT NULL
);
CREATE INDEX personal_memories_by_owner ON personal_memories (owner, confirmed_at, id);

ALTER TABLE conversations ADD COLUMN summary text,
  ADD COLUMN summary_at bigint,
  ADD CONSTRAINT conversations_dm_summary CHECK (
    (summary IS NULL AND summary_at IS NULL) OR
    (kind = 'dm' AND summary IS NOT NULL AND summary_at IS NOT NULL AND length(summary) <= 20000)
  );
