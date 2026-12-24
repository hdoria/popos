-- The email that takes an invite to whoever it is for (src/core/postgres/invite-email.ts, docs/adr/0013).

-- Whether that message left: null when none was asked for, false until the mail server takes it.
ALTER TABLE invites ADD COLUMN emailed boolean;

-- The invite a message is about. It says nothing of the invite: it is read again when the message's turn comes.
ALTER TABLE email_outbox ADD COLUMN invite_id text REFERENCES invites (hash) ON DELETE CASCADE;
ALTER TABLE email_outbox DROP CONSTRAINT email_outbox_kind_check;
ALTER TABLE email_outbox ADD CONSTRAINT email_outbox_kind_check CHECK (kind IN ('sign-in', 'confirm', 'changed', 'invite'));
ALTER TABLE email_outbox DROP CONSTRAINT email_outbox_check;
ALTER TABLE email_outbox ADD CONSTRAINT email_outbox_check CHECK ((kind IN ('sign-in', 'confirm')) = (code_id IS NOT NULL));
ALTER TABLE email_outbox ADD CONSTRAINT email_outbox_invite_check CHECK ((kind = 'invite') = (invite_id IS NOT NULL));
CREATE UNIQUE INDEX email_outbox_by_invite ON email_outbox (invite_id) WHERE invite_id IS NOT NULL;
