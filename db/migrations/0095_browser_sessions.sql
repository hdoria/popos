-- The browsers agents use (src/core/postgres/browser-sessions.ts, docs/adr/0017): each session belongs to one agent and
-- keeps its own sign-ins, on the runner and never here. With no row here, agents answer exactly as before.
CREATE TABLE browser_sessions (
  id text PRIMARY KEY,
  agent_id text NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  -- Where the agent may go and send, as siteOf writes them (src/shared/browser-sessions.ts).
  sites text[] NOT NULL CHECK (cardinality(sites) BETWEEN 1 AND 20),
  -- Goes up each time it changes hands: what was asked in a turn that passed is refused.
  turn bigint NOT NULL DEFAULT 0 CHECK (turn >= 0),
  -- Who has it now, for whom and until when. All three unset: nobody has it.
  held_by text CHECK (held_by IN ('agent', 'person')),
  person_id text REFERENCES people (id),
  until bigint,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  CONSTRAINT browser_sessions_held_check CHECK (num_nulls(held_by, person_id, until) IN (0, 3))
);
CREATE UNIQUE INDEX browser_sessions_by_name ON browser_sessions (agent_id, lower(name));

-- Who may use a session: these people, and whoever is in these teams. Nobody else, whatever their role.
CREATE TABLE browser_session_people (
  session_id text NOT NULL REFERENCES browser_sessions (id) ON DELETE CASCADE,
  person_id text NOT NULL REFERENCES people (id),
  PRIMARY KEY (session_id, person_id)
);
CREATE INDEX browser_session_people_by_person ON browser_session_people (person_id);

CREATE TABLE browser_session_teams (
  session_id text NOT NULL REFERENCES browser_sessions (id) ON DELETE CASCADE,
  team_id text NOT NULL REFERENCES teams (id) ON DELETE CASCADE,
  PRIMARY KEY (session_id, team_id)
);
CREATE INDEX browser_session_teams_by_team ON browser_session_teams (team_id);
