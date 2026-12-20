-- A stopped reply is terminal. It has neither a provider failure nor a revocation reason.
ALTER TABLE agent_replies DROP CONSTRAINT agent_replies_status_check,
  ADD CONSTRAINT agent_replies_status_check CHECK (status IN ('pending', 'running', 'done', 'failed', 'refused', 'cancelled'));
