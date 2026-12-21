-- Explicitly shared with the whole team. A source's file is its stable [[fontes/...]]
-- link. Only an uploaded file has original bytes. Neither is a path on the server.
CREATE TABLE wiki_sources (
  id text PRIMARY KEY,
  file text NOT NULL UNIQUE,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  kind text NOT NULL CHECK (kind IN ('note', 'file')),
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 1000000),
  data bytea CHECK (octet_length(data) BETWEEN 1 AND 10485760),
  -- Private identity of a publication from Documentos. Purging a document keeps its wiki copy.
  document_id text,
  document_version integer,
  added_at bigint NOT NULL,
  added_by text NOT NULL REFERENCES people (id),
  CONSTRAINT wiki_sources_document_key UNIQUE (document_id, document_version),
  CONSTRAINT wiki_sources_document_pair CHECK ((document_id IS NULL) = (document_version IS NULL)),
  CONSTRAINT wiki_sources_document_file CHECK (document_version IS NULL OR (kind = 'file' AND document_version > 0)),
  CONSTRAINT wiki_sources_original CHECK ((kind = 'file') = (data IS NOT NULL))
);
CREATE INDEX wiki_sources_by_time ON wiki_sources (added_at, id);

-- One set of writing instructions per installation. Until the first save the
-- server supplies its default in the installation's language.
CREATE TABLE wiki_instructions (
  id integer PRIMARY KEY CHECK (id = 1),
  body text NOT NULL CHECK (length(body) <= 1000000),
  updated_at bigint NOT NULL,
  updated_by text NOT NULL REFERENCES people (id)
);
