-- The teams an invite puts whoever accepts it in (src/core/postgres/invite-teams.ts, docs/postgres-teams.md). A team
-- deleted first leaves the invite, which still lets the person in.
CREATE TABLE invite_teams (
  invite text NOT NULL REFERENCES invites (hash) ON DELETE CASCADE,
  team_id text NOT NULL REFERENCES teams (id) ON DELETE CASCADE,
  PRIMARY KEY (invite, team_id)
);
CREATE INDEX invite_teams_by_team ON invite_teams (team_id);
