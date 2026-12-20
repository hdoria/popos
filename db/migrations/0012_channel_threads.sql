-- A personal preference in an agent DM or a channel setting when working alone.
-- The team rule is evaluated at send time. A conversation between two people has no setting.
ALTER TABLE conversations ADD COLUMN threads boolean NOT NULL DEFAULT false
  CONSTRAINT conversations_threads_check CHECK (NOT threads OR NOT pair);
