-- Documentos on PostgreSQL (src/core/postgres/documents.ts, docs/postgres-documents.md): each person's own folders and
-- files, apart from everyone else's. A person has one personal folder (no parent) and the folders they make inside it;
-- a folder's parent and a file's folder are always the same person's, which the composite keys hold whatever the
-- application sends. The bytes live here, as an attachment's do (0008), read only by the download, which asks again
-- on every request whether its person is still here. A name is a file's name, never a path: it is checked by the
-- application (documents-rules.ts) and kept within the limits below.
CREATE TABLE document_folders (
  id text PRIMARY KEY,
  owner text NOT NULL REFERENCES people (id) ON DELETE CASCADE,
  parent_id text,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  rule text NOT NULL DEFAULT '' CHECK (length(rule) <= 5000),
  created_at bigint NOT NULL,
  UNIQUE (owner, id),
  FOREIGN KEY (owner, parent_id) REFERENCES document_folders (owner, id),
  CHECK (parent_id <> id)
);
-- One personal folder each, and no two folders of the same name side by side (case aside).
CREATE UNIQUE INDEX document_folders_personal ON document_folders (owner) WHERE parent_id IS NULL;
CREATE UNIQUE INDEX document_folders_by_name ON document_folders (parent_id, lower(name)) WHERE parent_id IS NOT NULL;

-- A file in one of its person's folders. `body`: the text read from it, for the viewer and the search (none for a
-- picture, or a file whose text could not be read). Trashed: `trashed_at` set, still in its folder.
CREATE TABLE documents (
  id text PRIMARY KEY,
  owner text NOT NULL REFERENCES people (id) ON DELETE CASCADE,
  folder_id text NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  kind text NOT NULL CHECK (kind IN ('pdf', 'docx', 'xlsx', 'csv', 'markdown', 'text', 'html', 'image')),
  mime text NOT NULL,
  summary text NOT NULL DEFAULT '' CHECK (length(summary) <= 2000),
  size integer NOT NULL CHECK (size BETWEEN 1 AND 10485760),
  hash text NOT NULL CHECK (length(hash) = 64),
  data bytea NOT NULL CHECK (octet_length(data) = size),
  body text CHECK (length(body) <= 400000),
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  trashed_at bigint,
  FOREIGN KEY (owner, folder_id) REFERENCES document_folders (owner, id)
);
-- No two files of the same name in one folder out of the trash (case aside).
CREATE UNIQUE INDEX documents_by_name ON documents (folder_id, lower(name)) WHERE trashed_at IS NULL;
CREATE INDEX documents_by_owner ON documents (owner, updated_at);

-- What happened to a file, for its history: always by its person.
CREATE TABLE document_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  document_id text NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  at bigint NOT NULL,
  action text NOT NULL CHECK (action IN ('created', 'moved', 'renamed', 'trashed', 'restored')),
  detail text NOT NULL DEFAULT '' CHECK (length(detail) <= 300)
);
CREATE INDEX document_events_by_document ON document_events (document_id, id);
