-- Agents people talk to (src/core/postgres/agents.ts, agent-replies.ts, docs/postgres-agents.md): who they are, one
-- DM per person and agent, and each reply asked of one. The additions preserve existing rows,
-- and a database of the earlier schema reads the same once migrated. An agent's messages are rows of `messages` with
-- author_kind 'agent' and its id, as on SQLite. No agent opens a conversation: a DM stays its person's alone, and an
-- agent answers in a channel only where whoever called it reads.

-- Messages and a change of membership can share a millisecond. Capture the last sequence already
-- present when someone joins. Older memberships have only their time and omit ties from AI context.
-- A continuing reader keeps outstanding calls on closure, but the same boundary limits their context.
ALTER TABLE conversation_people
  ADD COLUMN joined_after_seq bigint,
  ADD COLUMN kept_access boolean NOT NULL DEFAULT false;

-- An agent: a name, the handle @ calls it by, and its instructions, which only whoever may manage agents reads.
-- It answers through the server's AI service: no model, key or tools of its own.
CREATE TABLE agents (
  id text PRIMARY KEY,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  handle text NOT NULL CHECK (handle ~ '^[a-z0-9][a-z0-9_-]{1,31}$'),
  instructions text NOT NULL DEFAULT '' CHECK (length(instructions) <= 4000),
  created_by text REFERENCES people (id),
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  archived_at bigint
);
-- Handles are lowercase (the check above), so two agents never answer to the same @.
CREATE UNIQUE INDEX agents_by_handle ON agents (handle);

-- One DM per person and agent: a DM's name is its agent's id and its owner its person, as on SQLite. Two pages
-- opening the same DM at once get the same conversation.
CREATE UNIQUE INDEX conversations_one_dm ON conversations (owner, name) WHERE kind = 'dm';

-- One reply asked of an agent by a person's message, and where its answer goes: that message's conversation and
-- thread, fixed when it was asked. One per message and agent, so nothing answers twice. `reason` says why one ended
-- without an answer, as a code: never the AI service's words, a prompt or what anyone wrote.
CREATE TABLE agent_replies (
  id text PRIMARY KEY,
  agent_id text NOT NULL REFERENCES agents (id),
  conversation_id text NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  request_id text NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  requested_by text NOT NULL REFERENCES people (id),
  thread_id text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'failed', 'refused')),
  reason text CHECK (reason IN ('not-configured', 'timeout', 'rate-limited', 'unavailable', 'rejected', 'refusal', 'incomplete', 'empty', 'network', 'interrupted', 'revoked')),
  answer_id text REFERENCES messages (id) ON DELETE SET NULL,
  created_at bigint NOT NULL,
  started_at bigint,
  finished_at bigint,
  UNIQUE (request_id, agent_id),
  CHECK ((status IN ('failed', 'refused')) = (reason IS NOT NULL))
);
-- What is still waiting or running, oldest first, and how much of it is one person's.
CREATE INDEX agent_replies_open ON agent_replies (created_at, id) WHERE status IN ('pending', 'running');
CREATE INDEX agent_replies_open_by_person ON agent_replies (requested_by) WHERE status IN ('pending', 'running');
