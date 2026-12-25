-- Whoever brings agents in from a file and sees only some of the team gets them in their selection, still in test
-- (src/core/postgres/agent-transfer.ts, docs/agent-transfer.md). 0075_agent_testing.sql counted on no selection ever
-- holding one. From now on effective_access takes them out for whoever doesn't manage agents. What is stored stays as
-- it is, so they come back with the permission, or at the release. Only the function changes, and no data.
CREATE OR REPLACE FUNCTION effective_access(person text, direct jsonb) RETURNS jsonb
LANGUAGE sql STABLE PARALLEL SAFE
RETURN CASE
  WHEN NOT EXISTS (SELECT 1 FROM agents WHERE testing) OR manages_agents(person) THEN access_with_teams(person, direct)
  WHEN direct->>'mode' IS NOT DISTINCT FROM 'picked' THEN (
    SELECT CASE WHEN jsonb_typeof(given->'agents') = 'array'
      THEN given || jsonb_build_object('agents', (given->'agents') - ARRAY(SELECT id FROM agents WHERE testing))
      ELSE given END
      FROM (SELECT access_with_teams(person, direct) AS given OFFSET 0) seen)
  ELSE jsonb_build_object('mode', 'all', 'sectors', '[]'::jsonb, 'agents', '[]'::jsonb, 'channels', '[]'::jsonb,
    'hidden', to_jsonb(ARRAY(SELECT id FROM agents WHERE testing ORDER BY id)))
END;
