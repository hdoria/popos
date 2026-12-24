-- Subscriptions through Grok Build too (docs/adr/0012). xAI answers through a subscription alone: no key of it is
-- kept, so ai_connections stays as it was.
ALTER TABLE ai_accounts DROP CONSTRAINT ai_accounts_provider_check;
ALTER TABLE ai_accounts ADD CONSTRAINT ai_accounts_provider_check CHECK (provider IN ('anthropic', 'openai', 'xai'));

ALTER TABLE ai_default DROP CONSTRAINT ai_default_provider_check;
ALTER TABLE ai_default ADD CONSTRAINT ai_default_provider_check
  CHECK (provider IN ('openai', 'anthropic', 'gemini', 'openrouter', 'deepseek', 'moonshot', 'zai', 'minimax', 'xai'));

ALTER TABLE agents DROP CONSTRAINT agents_ai_provider_check;
ALTER TABLE agents ADD CONSTRAINT agents_ai_provider_check
  CHECK (ai_provider IN ('openai', 'anthropic', 'gemini', 'openrouter', 'deepseek', 'moonshot', 'zai', 'minimax', 'xai'));

ALTER TABLE reply_receipts DROP CONSTRAINT reply_receipts_provider_check;
ALTER TABLE reply_receipts ADD CONSTRAINT reply_receipts_provider_check
  CHECK (provider IN ('openai', 'anthropic', 'gemini', 'openrouter', 'deepseek', 'moonshot', 'zai', 'minimax', 'xai'));
