-- A shared document and the source it created have the same commit.
ALTER TABLE document_events DROP CONSTRAINT document_events_action_check;
ALTER TABLE document_events ADD CONSTRAINT document_events_action_check
  CHECK (action IN ('created', 'moved', 'renamed', 'trashed', 'restored', 'version', 'reverted', 'approved', 'changes-asked', 'made-official', 'sent-to-wiki'));
