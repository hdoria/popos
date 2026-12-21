-- Keep the current file in documents. Only superseded versions take extra space.
-- Folder membership and permissions always come from the current document.
ALTER TABLE documents ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version >= 1);
CREATE TABLE document_versions (
  document_id text NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  -- A move to the team shares the current file. Older private revisions stay private.
  private_to text REFERENCES people (id) ON DELETE CASCADE,
  n integer NOT NULL CHECK (n >= 1),
  size integer NOT NULL CHECK (size BETWEEN 1 AND 10485760),
  hash text NOT NULL CHECK (length(hash) = 64),
  data bytea NOT NULL CHECK (octet_length(data) = size),
  body text CHECK (length(body) <= 400000),
  summary text NOT NULL CHECK (length(summary) <= 2000),
  PRIMARY KEY (document_id, n)
);
CREATE INDEX document_versions_by_audience ON document_versions (private_to);
ALTER TABLE document_events ADD COLUMN revision integer;
ALTER TABLE document_events DROP CONSTRAINT document_events_action_check;
ALTER TABLE document_events ADD CONSTRAINT document_events_action_check
  CHECK (action IN ('created', 'moved', 'renamed', 'trashed', 'restored', 'version', 'reverted'));
