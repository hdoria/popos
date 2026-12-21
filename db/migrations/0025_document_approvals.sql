-- Approval in the team's folders (src/core/postgres/document-approvals.ts, docs/postgres-documents.md). A team folder
-- may ask for approval, and every folder under it follows it; a personal folder never asks. A file saved there by
-- someone who does not decide waits (`review`) until an owner or an admin approves it (`official`, with the version
-- approved) or asks for changes (`draft`, with what to change). While a newer version waits, the one approved before
-- stays in `official_version`.
--
-- Only adds columns and widens the events' actions: what 0018 to 0021 wrote reads the same, with no status.
ALTER TABLE document_folders
  ADD COLUMN needs_approval boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT document_folders_approval CHECK (team OR NOT needs_approval);

ALTER TABLE documents
  ADD COLUMN status text CHECK (status IN ('draft', 'review', 'official')),
  ADD COLUMN official_version integer,
  ADD COLUMN status_by text REFERENCES people (id) ON DELETE SET NULL,
  ADD COLUMN status_at bigint,
  ADD COLUMN status_note text NOT NULL DEFAULT '' CHECK (length(status_note) <= 2000),
  -- The approved version is one the file has had; only a draft (sent back, then moved) is ever personal.
  ADD CONSTRAINT documents_official_version CHECK (official_version >= 1 AND official_version <= version),
  ADD CONSTRAINT documents_status_scope CHECK (team OR status IS NULL OR status = 'draft'),
  ADD CONSTRAINT documents_status_stamp CHECK ((status IS NULL) = (status_at IS NULL));

ALTER TABLE document_events DROP CONSTRAINT document_events_action_check;
ALTER TABLE document_events ADD CONSTRAINT document_events_action_check
  CHECK (action IN ('created', 'moved', 'renamed', 'trashed', 'restored', 'version', 'reverted', 'approved', 'changes-asked', 'made-official'));
