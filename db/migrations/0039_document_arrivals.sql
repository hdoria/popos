-- The uploader owns the suggestions even when they choose a shared destination.
-- A document revision invalidates the suggestion and its dates. A reminder
-- someone explicitly set up stays independent of the original file.
CREATE TABLE document_arrivals (
  document_id text PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
  person_id text NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  version integer NOT NULL CHECK (version > 0),
  arrived_at bigint NOT NULL,
  note text NOT NULL,
  suggested_folder_id text REFERENCES document_folders(id) ON DELETE SET NULL,
  suggested_name text
);
CREATE INDEX document_arrivals_person ON document_arrivals(person_id);
CREATE TABLE document_dates (
  id text PRIMARY KEY,
  document_id text NOT NULL REFERENCES document_arrivals(document_id) ON DELETE CASCADE,
  day text NOT NULL,
  description text NOT NULL,
  dismissed boolean NOT NULL DEFAULT false,
  routine_id text REFERENCES routines(id) ON DELETE CASCADE
);
CREATE INDEX document_dates_document ON document_dates(document_id);
