-- Only recipes maintained in this installation. An empty list means all agents.
-- Keep the original IDs when an agent is archived, so the last assignment
-- can never disappear and accidentally turn a private recipe into a global one.
CREATE TABLE skills (
  id text PRIMARY KEY,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  description text NOT NULL CHECK (length(description) > 0),
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 1000000),
  agents text[] NOT NULL,
  state text NOT NULL CHECK (state IN ('active', 'archived')),
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE UNIQUE INDEX skills_active_name ON skills (name) WHERE state = 'active';

-- Save the text before a change. Restoring it keeps the current assignments.
CREATE TABLE skill_versions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  skill_id text NOT NULL REFERENCES skills (id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  description text NOT NULL CHECK (length(description) > 0),
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 1000000),
  person_id text NOT NULL REFERENCES people (id),
  at bigint NOT NULL
);
CREATE INDEX skill_versions_by_skill ON skill_versions (skill_id, at, id);
