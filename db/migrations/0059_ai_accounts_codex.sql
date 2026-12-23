-- Subscriptions through Codex too (docs/adr/0012), beside Claude Code's.
ALTER TABLE ai_accounts DROP CONSTRAINT ai_accounts_provider_check;
ALTER TABLE ai_accounts ADD CONSTRAINT ai_accounts_provider_check CHECK (provider IN ('anthropic', 'openai'));

-- And one more reason not to answer: the account's workspace sets how its program runs.
ALTER TABLE agent_replies DROP CONSTRAINT agent_replies_reason_check;
ALTER TABLE agent_replies ADD CONSTRAINT agent_replies_reason_check CHECK (reason IN (
  'not-configured', 'timeout', 'rate-limited', 'unavailable', 'rejected', 'refusal', 'incomplete', 'empty', 'network',
  'interrupted', 'revoked', 'provider-unavailable', 'files-unsupported', 'signed-out', 'plan-limit', 'program-missing',
  'account-managed'
));
