-- AI providers an administrator connects (src/core/postgres/ai-connections.ts, docs/adr/0009): their keys, sealed
-- under the server's own key, which the database never holds; what agents use by default; and what each agent uses.
-- With no row here, agents answer through the server's own settings exactly as before.

-- One key per provider. A new key is a new row with an id of its own, which its seal is bound to.
CREATE TABLE ai_connections (
  id text PRIMARY KEY,
  provider text NOT NULL UNIQUE CHECK (provider IN ('openai', 'anthropic', 'gemini', 'openrouter', 'deepseek', 'moonshot', 'zai', 'minimax')),
  sealed_key text NOT NULL CHECK (length(sealed_key) BETWEEN 1 AND 1024),
  last4 text NOT NULL CHECK (length(last4) = 4),
  -- review: a restored copy, until an administrator checks the key again.
  status text NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'review')),
  created_at bigint NOT NULL,
  checked_at bigint NOT NULL
);

-- The provider and model of whoever has no choice of their own. No row: the server's own settings.
CREATE TABLE ai_default (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  provider text NOT NULL CHECK (provider IN ('openai', 'anthropic', 'gemini', 'openrouter', 'deepseek', 'moonshot', 'zai', 'minimax')),
  model text NOT NULL CHECK (model ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$'),
  updated_at bigint NOT NULL
);

-- Unset on every agent there is: they go on with the default. The choice outlives its provider's connection, so an
-- agent stops with a clear reason instead of moving to another provider.
ALTER TABLE agents
  ADD COLUMN ai_provider text CHECK (ai_provider IN ('openai', 'anthropic', 'gemini', 'openrouter', 'deepseek', 'moonshot', 'zai', 'minimax')),
  ADD COLUMN ai_model text CHECK (ai_model ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$'),
  ADD CONSTRAINT agents_ai_check CHECK ((ai_provider IS NULL) = (ai_model IS NULL));

-- provider-unavailable: the provider or model an agent uses is not connected. files-unsupported: its model does not
-- take the files sent.
ALTER TABLE agent_replies DROP CONSTRAINT agent_replies_reason_check;
ALTER TABLE agent_replies ADD CONSTRAINT agent_replies_reason_check CHECK (reason IN (
  'not-configured', 'timeout', 'rate-limited', 'unavailable', 'rejected', 'refusal', 'incomplete', 'empty', 'network',
  'interrupted', 'revoked', 'provider-unavailable', 'files-unsupported'
));

-- Every call so far went to OpenAI. OpenRouter's model names carry a slash.
ALTER TABLE reply_receipts ADD COLUMN provider text CHECK (provider IN ('openai', 'anthropic', 'gemini', 'openrouter', 'deepseek', 'moonshot', 'zai', 'minimax'));
UPDATE reply_receipts SET provider = 'openai';
ALTER TABLE reply_receipts DROP CONSTRAINT reply_receipts_model_check;
ALTER TABLE reply_receipts ADD CONSTRAINT reply_receipts_model_check CHECK (model ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$');
