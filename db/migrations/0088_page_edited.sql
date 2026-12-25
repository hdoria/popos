-- What an agent says when a wiki page it read was edited again after its answer started over
-- (src/core/postgres/agent-replies.ts, startOver).
ALTER TABLE agent_replies DROP CONSTRAINT agent_replies_reason_check;
ALTER TABLE agent_replies ADD CONSTRAINT agent_replies_reason_check CHECK (reason IN (
  'not-configured', 'timeout', 'rate-limited', 'unavailable', 'rejected', 'refusal', 'incomplete', 'empty', 'network',
  'interrupted', 'revoked', 'provider-unavailable', 'files-unsupported', 'signed-out', 'plan-limit', 'program-missing',
  'account-managed', 'account-private', 'spending-limit', 'page-edited'
));
