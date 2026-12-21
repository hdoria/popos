-- Leaving, passing on and setting aside a closed channel (src/core/postgres/channel-keeping.ts,
-- docs/postgres-channels.md), and a channel's fixed agents.
--
-- archived: set aside by its last person when they left. Only a closed channel that isn't between two people is set
-- aside: everyone else would read an open one, and a pair stays read by whoever is left in it.
-- kept_at: when a closed channel last got a new keeper (someone who looked after it left, or passed it on).
-- agent_ids: the agents that answer in a channel without being called by name (setChannelMembers). Never in a DM,
-- whose agent is its name, nor in a pair, where no agent answers.
ALTER TABLE conversations
  ADD COLUMN archived boolean NOT NULL DEFAULT false
    CONSTRAINT conversations_archived_check CHECK (NOT archived OR (kind = 'channel' AND closed AND NOT pair)),
  ADD COLUMN kept_at bigint,
  ADD COLUMN agent_ids text[] NOT NULL DEFAULT '{}'
    CONSTRAINT conversations_agent_ids_check CHECK (cardinality(agent_ids) = 0 OR (kind = 'channel' AND NOT pair));
