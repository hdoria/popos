-- Keep the association private. Deleting the message or the document drops only the link.
-- Different readers can keep independent copies in folders they do not share.
CREATE TABLE document_attachments (
  document_id text PRIMARY KEY REFERENCES documents (id) ON DELETE CASCADE,
  attachment_id text NOT NULL REFERENCES message_attachments (id) ON DELETE CASCADE
);
CREATE INDEX document_attachments_by_attachment ON document_attachments (attachment_id);
