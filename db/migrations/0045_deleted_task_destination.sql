-- A deleted channel remains an unavailable destination on its owners' boards.
-- Only two nulls mean the person chose the agent's DM.
ALTER TABLE tasks
  ADD COLUMN deleted_conversation_id text,
  ADD CONSTRAINT tasks_one_destination CHECK (conversation_id IS NULL OR deleted_conversation_id IS NULL);
