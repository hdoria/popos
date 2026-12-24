-- An agent in test (src/core/postgres/agents.ts, docs/postgres-agents.md): made, and seen only by whoever manages agents
-- until one of them releases it to the team. Every agent there already is was released.
ALTER TABLE agents ADD COLUMN testing boolean NOT NULL DEFAULT false;
CREATE INDEX agents_in_test ON agents (id) WHERE testing;

-- Whether a person manages agents, by their base role, what every member holds or a role of theirs: the answer
-- permissionsFor (src/shared/administration.ts) gives. test/postgres-agent-testing.test.ts holds the two together.
CREATE FUNCTION manages_agents(person text) RETURNS boolean
LANGUAGE sql STABLE STRICT PARALLEL SAFE
RETURN EXISTS (SELECT 1 FROM people WHERE id = person AND role IN ('owner', 'admin'))
  OR EXISTS (SELECT 1 FROM member_permissions WHERE 'manage_agents' = ANY (permissions))
  OR EXISTS (SELECT 1 FROM person_roles pr JOIN roles r ON r.id = pr.role_id
              WHERE pr.person_id = person AND 'manage_agents' = ANY (r.permissions));

-- What teams add (0053_teams.sql) keeps its body under a name of its own, and effective_access stays the one place that
-- says what a person sees. Someone who picks out agents never has one in test among them: nothing gives one before its
-- release. Someone who sees everything gets the agents in test by name, in `hidden`, unless they manage agents.
ALTER FUNCTION effective_access(text, jsonb) RENAME TO access_with_teams;
CREATE FUNCTION effective_access(person text, direct jsonb) RETURNS jsonb
LANGUAGE sql STABLE PARALLEL SAFE
RETURN CASE
  WHEN direct->>'mode' IS NOT DISTINCT FROM 'picked' THEN access_with_teams(person, direct)
  WHEN NOT EXISTS (SELECT 1 FROM agents WHERE testing) OR manages_agents(person) THEN direct
  ELSE jsonb_build_object('mode', 'all', 'sectors', '[]'::jsonb, 'agents', '[]'::jsonb, 'channels', '[]'::jsonb,
    'hidden', to_jsonb(ARRAY(SELECT id FROM agents WHERE testing ORDER BY id)))
END;
