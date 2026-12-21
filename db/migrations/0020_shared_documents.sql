-- Team folders in Documentos (src/core/postgres/documents.ts, document-access.ts, docs/postgres-documents.md). Beside
-- each person's personal folder (0018) the team keeps folders of its own: a folder at the top made by an owner or an
-- admin, the folders inside it, and the files in them. Who sees and who edits a team folder is said per person (or for
-- everyone) on the folder itself, or else comes from the nearest folder above that says it; with nothing said up to the
-- top only the owner and the admins do. A personal folder and what is in it stay its person's alone, the owner and the
-- admins included: no row here can say otherwise.
--
-- A folder or a file belongs to one person (`owner` set, `team` false) or to the team (`owner` null, `team` true). The
-- keys hold it whatever the application sends: a personal folder's parent and a personal file's folder are the same
-- person's (0018), a team folder's parent and a team file's folder are the team's, and an access row names only a team
-- folder. A personal file becomes the team's only when its person moves it into a team folder, and changes `owner` and
-- `team` in the same statement. Only adds columns, a table and keys: what 0018 wrote reads the same, as personal.

ALTER TABLE document_folders
  ALTER COLUMN owner DROP NOT NULL,
  ADD COLUMN team boolean NOT NULL DEFAULT false,
  -- Whether this folder says who sees it (`everyone` and its access rows) or follows the folder above it.
  ADD COLUMN own_access boolean NOT NULL DEFAULT false,
  ADD COLUMN everyone text CHECK (everyone IN ('view', 'edit')),
  ADD COLUMN created_by text REFERENCES people (id) ON DELETE SET NULL,
  ADD CONSTRAINT document_folders_scope CHECK (team = (owner IS NULL)),
  ADD CONSTRAINT document_folders_access CHECK ((team OR NOT own_access) AND (own_access OR everyone IS NULL)),
  ADD CONSTRAINT document_folders_team_id_key UNIQUE (team, id),
  ADD CONSTRAINT document_folders_team_parent_fkey FOREIGN KEY (team, parent_id) REFERENCES document_folders (team, id);
UPDATE document_folders SET created_by = owner;
-- No two team folders of the same name at the top (case aside); inside a folder 0018's index already holds it.
CREATE UNIQUE INDEX document_folders_team_roots ON document_folders (lower(name)) WHERE parent_id IS NULL AND team;

ALTER TABLE documents
  ALTER COLUMN owner DROP NOT NULL,
  ADD COLUMN team boolean NOT NULL DEFAULT false,
  ADD COLUMN created_by text REFERENCES people (id) ON DELETE SET NULL,
  ADD COLUMN updated_by text REFERENCES people (id) ON DELETE SET NULL,
  ADD CONSTRAINT documents_scope CHECK (team = (owner IS NULL)),
  ADD CONSTRAINT documents_team_folder_fkey FOREIGN KEY (team, folder_id) REFERENCES document_folders (team, id);
UPDATE documents SET created_by = owner, updated_by = owner;
CREATE INDEX documents_by_folder ON documents (folder_id, updated_at);

-- Who sees (`view`) or also changes (`edit`) what is in a team folder that says its own access. Only a team folder:
-- `team` is always true and the key names the folder with it. Someone removed keeps no row that the application reads.
CREATE TABLE document_folder_access (
  folder_id text NOT NULL,
  team boolean NOT NULL DEFAULT true CHECK (team),
  person_id text NOT NULL REFERENCES people (id) ON DELETE CASCADE,
  level text NOT NULL CHECK (level IN ('view', 'edit')),
  granted_by text REFERENCES people (id) ON DELETE SET NULL,
  granted_at bigint NOT NULL,
  PRIMARY KEY (folder_id, person_id),
  FOREIGN KEY (team, folder_id) REFERENCES document_folders (team, id) ON DELETE CASCADE
);
CREATE INDEX document_folder_access_by_person ON document_folder_access (person_id);

-- Who did each thing to a file, and who may read it: what happened while a file was someone's personal one stays theirs
-- (`private_to`) after it goes to the team. A move names the folder by id (`folder_id`), shown by name only to whoever
-- sees that folder when they read it.
ALTER TABLE document_events
  ADD COLUMN by_person text REFERENCES people (id) ON DELETE SET NULL,
  ADD COLUMN private_to text REFERENCES people (id) ON DELETE CASCADE,
  ADD COLUMN folder_id text CHECK (length(folder_id) <= 200);
UPDATE document_events e SET by_person = d.owner, private_to = d.owner FROM documents d WHERE d.id = e.document_id;
