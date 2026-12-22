-- Teams of people (src/core/postgres/teams.ts, docs/postgres-teams.md): a name, its people, some of whom manage it,
-- and the agents and open channels it gives them. Only adds tables and functions: with no team, everyone's access
-- reads exactly as it was stored.

CREATE TABLE teams (
  id text PRIMARY KEY,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  created_by text REFERENCES people (id),
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
-- Two teams never read as the same name.
CREATE UNIQUE INDEX teams_by_name ON teams (lower(name));

-- Managing is a mark on being in the team, so no one manages a team they are not in.
CREATE TABLE team_people (
  team_id text NOT NULL REFERENCES teams (id) ON DELETE CASCADE,
  person_id text NOT NULL REFERENCES people (id),
  manager boolean NOT NULL DEFAULT false,
  added_by text REFERENCES people (id),
  added_at bigint NOT NULL,
  PRIMARY KEY (team_id, person_id)
);
CREATE INDEX team_people_by_person ON team_people (person_id);

CREATE TABLE team_agents (
  team_id text NOT NULL REFERENCES teams (id) ON DELETE CASCADE,
  agent_id text NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
  granted_by text REFERENCES people (id),
  granted_at bigint NOT NULL,
  PRIMARY KEY (team_id, agent_id)
);
CREATE INDEX team_agents_by_agent ON team_agents (agent_id);

CREATE TABLE team_channels (
  team_id text NOT NULL REFERENCES teams (id) ON DELETE CASCADE,
  conversation_id text NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  granted_by text REFERENCES people (id),
  granted_at bigint NOT NULL,
  PRIMARY KEY (team_id, conversation_id)
);
CREATE INDEX team_channels_by_conversation ON team_channels (conversation_id);

-- What a person sees now, from the selection stored for them (people.access): the selection plus what each of their
-- teams gives, while the agent is active and the channel is open. Every read of someone's access goes through here
-- (docs/adr/0008-acesso-efetivo-das-equipes.md); test/postgres-access-reads.test.ts refuses one that doesn't.
-- NULL and 'all' see everything already, and someone in no team keeps the stored value as it is, malformed or not.
CREATE FUNCTION effective_access(person text, direct jsonb) RETURNS jsonb
LANGUAGE sql STABLE STRICT PARALLEL SAFE
RETURN CASE
  WHEN direct->>'mode' IS DISTINCT FROM 'picked' OR NOT EXISTS (SELECT 1 FROM team_people WHERE person_id = person) THEN direct
  ELSE direct || jsonb_build_object(
    'agents', to_jsonb(ARRAY(
      SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(direct->'agents') = 'array' THEN direct->'agents' ELSE '[]' END)
      UNION
      SELECT g.agent_id FROM team_people t
        JOIN team_agents g ON g.team_id = t.team_id
        JOIN agents a ON a.id = g.agent_id AND a.archived_at IS NULL
       WHERE t.person_id = person)),
    'channels', to_jsonb(ARRAY(
      SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(direct->'channels') = 'array' THEN direct->'channels' ELSE '[]' END)
      UNION
      SELECT g.conversation_id FROM team_people t
        JOIN team_channels g ON g.team_id = t.team_id
        JOIN conversations c ON c.id = g.conversation_id AND c.kind = 'channel' AND NOT c.closed AND NOT c.pair AND NOT c.archived
       WHERE t.person_id = person)))
END;

-- The same answer about one conversation only, for a send, which asks it about everyone here: whether they see it, and
-- which of the agents pinned in it, since the event each gets names those. What they see of the rest is left out, not
-- built, so nothing else is ever allowed by it. The conditions on the channel are
-- those above; test/postgres-teams.test.ts holds the two together.
CREATE FUNCTION access_in(person text, direct jsonb, conversation text) RETURNS jsonb
LANGUAGE sql STABLE STRICT PARALLEL SAFE
RETURN CASE
  WHEN direct->>'mode' IS DISTINCT FROM 'picked' THEN direct
  ELSE jsonb_build_object('mode', 'picked', 'sectors', '[]'::jsonb, 'agents', to_jsonb(ARRAY(
      SELECT pinned.id FROM conversations here CROSS JOIN unnest(here.agent_ids) AS pinned(id)
       WHERE here.id = conversation AND ((jsonb_typeof(direct->'agents') = 'array' AND direct->'agents' ? pinned.id) OR EXISTS (
         SELECT 1 FROM team_people t
           JOIN team_agents g ON g.team_id = t.team_id AND g.agent_id = pinned.id
           JOIN agents a ON a.id = g.agent_id AND a.archived_at IS NULL
          WHERE t.person_id = person)))), 'channels', CASE
    WHEN (jsonb_typeof(direct->'channels') = 'array' AND direct->'channels' ? conversation) OR EXISTS (
      SELECT 1 FROM team_people t
        JOIN team_channels g ON g.team_id = t.team_id AND g.conversation_id = conversation
        JOIN conversations c ON c.id = g.conversation_id AND c.kind = 'channel' AND NOT c.closed AND NOT c.pair AND NOT c.archived
       WHERE t.person_id = person) THEN jsonb_build_array(conversation)
    ELSE '[]'::jsonb END)
END;
