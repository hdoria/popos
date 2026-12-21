-- Whether an agent reads the team wiki (src/core/postgres/agents.ts, docs/postgres-agents.md). Off for every agent
-- here before this migration and for every new one: only whoever may manage agents turns it on, agent by agent.
ALTER TABLE agents
  ADD COLUMN wiki text NOT NULL DEFAULT 'none',
  ADD CONSTRAINT agents_wiki_check CHECK (wiki IN ('none', 'read'));
