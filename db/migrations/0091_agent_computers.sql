-- Where agents run code (src/core/postgres/computers.ts, docs/agent-computers.md). Nothing runs until there is a row in
-- both tables and the person asking holds use_computers.
-- key_hash: the SHA-256 of the key its link signs in with, never the key.
CREATE TABLE runners (
  id text PRIMARY KEY,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  key_hash text NOT NULL UNIQUE,
  created_at bigint NOT NULL
);
CREATE UNIQUE INDEX runners_by_name ON runners (lower(name));

-- No row: the agent uses none.
CREATE TABLE computer_access (
  agent_id text PRIMARY KEY REFERENCES agents (id) ON DELETE CASCADE,
  granted_at bigint NOT NULL
);

-- use_computers: having an agent run code. No member holds it until a role, or the owner for every member, gives it.
ALTER TABLE roles DROP CONSTRAINT roles_permissions_check;
ALTER TABLE roles ADD CONSTRAINT roles_permissions_check CHECK (permissions <@ ARRAY[
  'post', 'talk_to_agents', 'dm_agents', 'create_channels', 'use_computers', 'invite_members', 'manage_agents',
  'manage_members', 'manage_roles'
]::text[]);
ALTER TABLE member_permissions DROP CONSTRAINT member_permissions_permissions_check;
ALTER TABLE member_permissions ADD CONSTRAINT member_permissions_permissions_check CHECK (permissions <@ ARRAY[
  'post', 'talk_to_agents', 'dm_agents', 'create_channels', 'use_computers', 'invite_members', 'manage_agents'
]::text[]);
