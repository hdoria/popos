-- The pause of every agent at once (src/core/postgres/agent-pause.ts, docs/postgres-agents.md). It is kept with the
-- data, so a restart or a restored copy stays paused. No row, or no time in it: agents answer.
-- The revision goes up with each change, so late news of an earlier one never replaces it.
CREATE TABLE agent_pause (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  paused_at bigint,
  revision bigint NOT NULL
);
