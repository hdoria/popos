-- A board for each team (src/core/postgres/team-board.ts, docs/postgres-team-board.md): its columns and its cards.
-- Only adds tables, and the three columns every team starts with. A person's own to-dos (tasks) stay as they were.

-- A column a team starts with has no name until someone writes one: each reader sees it in their own language.
CREATE TABLE team_columns (
  id text PRIMARY KEY,
  team_id text NOT NULL REFERENCES teams (id) ON DELETE CASCADE,
  starting text CHECK (starting IN ('todo', 'doing', 'done')),
  name text CHECK (length(name) BETWEEN 1 AND 40),
  position integer NOT NULL,
  UNIQUE (team_id, id),
  CONSTRAINT team_columns_named CHECK (name IS NOT NULL OR starting IS NOT NULL)
);

-- The column is one of the same team's. Deleting a column never takes its cards along: it is refused while any is there.
CREATE TABLE team_cards (
  id text PRIMARY KEY,
  team_id text NOT NULL REFERENCES teams (id) ON DELETE CASCADE,
  column_id text NOT NULL,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  notes text CHECK (length(notes) <= 8000),
  person_id text REFERENCES people (id),
  due_at bigint CHECK (due_at > 0 AND due_at <= 8640000000000000),
  position integer NOT NULL,
  created_by text REFERENCES people (id),
  created_at bigint NOT NULL,
  FOREIGN KEY (team_id, column_id) REFERENCES team_columns (team_id, id)
);
CREATE INDEX team_cards_by_column ON team_cards (team_id, column_id, position);

INSERT INTO team_columns (id, team_id, starting, position)
SELECT gen_random_uuid()::text, t.id, s.starting, s.position
  FROM teams t CROSS JOIN (VALUES ('todo', 0), ('doing', 1), ('done', 2)) AS s (starting, position);
