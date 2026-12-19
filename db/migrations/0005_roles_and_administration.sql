-- Custom roles (src/core/postgres/administration.ts): a name and the permissions it gives a member, on top of the
-- base role each person has (owner, admin, member). Only adds tables: what exists keeps its meaning, and a database
-- of the earlier schema reads the same once migrated. No role opens a conversation: access to a closed channel or a
-- conversation between two people stays with its people (conversation_people).

-- The permissions a role may hold, as src/shared/administration.ts lists them. A key not listed is refused here, so
-- a role never holds one that no code checks.
CREATE TABLE roles (
  id text PRIMARY KEY,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  permissions text[] NOT NULL DEFAULT '{}'
    CHECK (permissions <@ ARRAY['post', 'talk_to_agents', 'dm_agents', 'create_channels', 'invite_members', 'manage_agents', 'manage_members', 'manage_roles']::text[]),
  created_by text REFERENCES people (id),
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
-- Two roles never read as the same name.
CREATE UNIQUE INDEX roles_by_name ON roles (lower(name));

-- Who holds which role. Deleting a role takes it from everyone in the same statement, so nothing it gave is left.
CREATE TABLE person_roles (
  person_id text NOT NULL REFERENCES people (id),
  role_id text NOT NULL REFERENCES roles (id) ON DELETE CASCADE,
  granted_by text REFERENCES people (id),
  granted_at bigint NOT NULL,
  PRIMARY KEY (person_id, role_id)
);
CREATE INDEX person_roles_by_role ON person_roles (role_id);

-- One row: what every member holds without a role. Writing, calling agents in channels and in DMs, and creating
-- channels, as any member of a Tucano may today. Never a permission that acts on people or on permissions.
CREATE TABLE member_permissions (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  permissions text[] NOT NULL
    CHECK (permissions <@ ARRAY['post', 'talk_to_agents', 'dm_agents', 'create_channels', 'invite_members', 'manage_agents']::text[]),
  updated_at bigint NOT NULL
);
INSERT INTO member_permissions (permissions, updated_at) VALUES ('{post,talk_to_agents,dm_agents,create_channels}', 0);

-- The pending invites a person made, to take them back when that person may no longer invite.
CREATE INDEX invites_pending_by_creator ON invites (created_by) WHERE used_at IS NULL AND revoked_at IS NULL;
