-- Agents that read a team folder in Documentos (src/core/postgres/documents.ts, document-access.ts,
-- docs/postgres-documents.md). Beside who of the people sees a team folder (0020), a team folder that says its own access
-- may also say that every agent reads it (`all_agents`) or that some agents do (document_folder_agent_access); the
-- folders under it follow it until one says its own, as for people. Reading only: no row here lets an agent save,
-- and nothing names a sector. With nothing said, no agent reads a folder. A personal folder is never opened to an
-- agent by a row of its own: `all_agents` needs `own_access`, which only a team folder has (0020), and an agent's row
-- names a team folder with its key.
--
-- Only adds a column and a table: what 0018 to 0026 wrote reads the same, with no agent reading anything.
ALTER TABLE document_folders
  ADD COLUMN all_agents text CHECK (all_agents = 'read'),
  ADD CONSTRAINT document_folders_all_agents CHECK (own_access OR all_agents IS NULL);

-- One agent that reads what is in a team folder saying its own access, and who said so. An agent set aside keeps its
-- row, read by no one until it comes back; one deleted takes its rows with it.
CREATE TABLE document_folder_agent_access (
  folder_id text NOT NULL,
  team boolean NOT NULL DEFAULT true CHECK (team),
  agent_id text NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
  level text NOT NULL CHECK (level = 'read'),
  granted_by text REFERENCES people (id) ON DELETE SET NULL,
  granted_at bigint NOT NULL,
  PRIMARY KEY (folder_id, agent_id),
  FOREIGN KEY (team, folder_id) REFERENCES document_folders (team, id) ON DELETE CASCADE
);
CREATE INDEX document_folder_agent_access_by_agent ON document_folder_agent_access (agent_id);
