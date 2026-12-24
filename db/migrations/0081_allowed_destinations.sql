-- Where agents may reach outside this installation (src/core/postgres/destinations.ts, docs/postgres-destinations.md).
-- It is kept with the data, so a restart keeps it. No row, or restricted off: any address, as before this migration.
-- The revision goes up with each change, so nobody saves over a list they did not see.
CREATE TABLE allowed_destinations (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  restricted boolean NOT NULL,
  domains jsonb NOT NULL CHECK (jsonb_typeof(domains) = 'array'),
  revision bigint NOT NULL
);

-- blocked: approved, and never sent, because the service is not one of the allowed destinations.
ALTER TABLE tool_approvals DROP CONSTRAINT tool_approvals_status_check;
ALTER TABLE tool_approvals ADD CONSTRAINT tool_approvals_status_check CHECK (status IN (
  'pending', 'done', 'refused', 'expired', 'revoked', 'failed', 'running', 'changed', 'unknown', 'reconnected', 'blocked'
));
