-- Subscriptions agents answer through (docs/adr/0012). Which accounts there are and how they stand. The sign-in itself
-- is in a folder of the provider's own program, outside the database and its backups.
CREATE TABLE ai_accounts (
  id text PRIMARY KEY,
  provider text NOT NULL CHECK (provider = 'anthropic'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  -- signed-out: nobody finished signing in, or someone has to again. limited: the plan's own limit.
  status text NOT NULL DEFAULT 'signed-out' CHECK (status IN ('ready', 'limited', 'signed-out')),
  -- When a limited one renews. Unset when the program did not say.
  limited_until bigint,
  plan text,
  -- The plan's windows at the last answer.
  usage jsonb,
  created_at bigint NOT NULL,
  signed_in_at bigint,
  CONSTRAINT ai_accounts_signed_in_check CHECK (status = 'signed-out' OR signed_in_at IS NOT NULL)
);
CREATE UNIQUE INDEX ai_accounts_name ON ai_accounts (lower(name));

-- Unset: the provider's key answers, as before. No reference: the choice outlives its account, so an agent stops with
-- a clear reason instead of moving to a key or to another account.
ALTER TABLE agents
  ADD COLUMN ai_account text,
  ADD CONSTRAINT agents_ai_account_check CHECK (ai_account IS NULL OR ai_provider IS NOT NULL);
ALTER TABLE ai_default ADD COLUMN account text;

-- What a subscription can fail with: signed out, at the plan's limit, or its program can't run on this server.
ALTER TABLE agent_replies DROP CONSTRAINT agent_replies_reason_check;
ALTER TABLE agent_replies ADD CONSTRAINT agent_replies_reason_check CHECK (reason IN (
  'not-configured', 'timeout', 'rate-limited', 'unavailable', 'rejected', 'refusal', 'incomplete', 'empty', 'network',
  'interrupted', 'revoked', 'provider-unavailable', 'files-unsupported', 'signed-out', 'plan-limit', 'program-missing'
));
