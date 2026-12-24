-- The month's limit on what AI services may use here, and what they used (src/core/postgres/ai-limit.ts,
-- docs/postgres-reports.md). Both in tokens. No row in ai_limit: no limit.
CREATE TABLE ai_limit (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  tokens bigint NOT NULL CHECK (tokens >= 0)
);

-- One row per month, as the server's clock has it. It names nobody and points at no conversation, so what was used
-- stays when either is deleted. A call in progress counts for the room it took.
-- `held` is the part of `tokens` no count vouches for: calls in progress, and those that ended without one.
CREATE TABLE ai_months (
  month text PRIMARY KEY CHECK (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  tokens bigint NOT NULL CHECK (tokens >= 0),
  held bigint NOT NULL DEFAULT 0 CHECK (held >= 0)
);

-- From the counts there are. Every month of them: near its turn, the server's clock and this one's may be in two.
INSERT INTO ai_months (month, tokens)
SELECT to_char(to_timestamp(at / 1000.0), 'YYYY-MM'), sum(tokens)
  FROM (
    SELECT x.tokens, r.finished_at AS at FROM reply_receipts x JOIN agent_replies r ON r.id = x.reply_id
    UNION ALL
    SELECT tokens, at FROM ai_usage
  ) used
 WHERE at IS NOT NULL AND tokens IS NOT NULL
 GROUP BY 1;

-- What an agent says once the limit is reached.
ALTER TABLE agent_replies DROP CONSTRAINT agent_replies_reason_check;
ALTER TABLE agent_replies ADD CONSTRAINT agent_replies_reason_check CHECK (reason IN (
  'not-configured', 'timeout', 'rate-limited', 'unavailable', 'rejected', 'refusal', 'incomplete', 'empty', 'network',
  'interrupted', 'revoked', 'provider-unavailable', 'files-unsupported', 'signed-out', 'plan-limit', 'program-missing',
  'account-managed', 'account-private', 'spending-limit'
));
