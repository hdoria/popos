-- Subscriptions through Codex too (docs/adr/0012), beside Claude Code's.
ALTER TABLE ai_accounts DROP CONSTRAINT ai_accounts_provider_check;
ALTER TABLE ai_accounts ADD CONSTRAINT ai_accounts_provider_check CHECK (provider IN ('anthropic', 'openai'));
