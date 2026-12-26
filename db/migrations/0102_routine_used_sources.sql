-- Which sources the runs of a routine looked something up in (docs/postgres-routines.md, "A source that went"), so that
-- whoever saved it hears once when one of them is out of its reach. Never what a run read there, nor a name. Nothing is
-- known of the runs from before this: their routines say nothing of what they lost.
CREATE TABLE routine_used_sources (
  routine_id text NOT NULL REFERENCES routines (id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('folder', 'service', 'wiki')),
  -- The folder or the connected service, and empty for the wiki, which is one. No foreign key: one that was deleted went
  -- too.
  source_id text NOT NULL,
  PRIMARY KEY (routine_id, kind, source_id),
  CONSTRAINT routine_used_sources_id_check CHECK ((kind = 'wiki') = (source_id = ''))
);
