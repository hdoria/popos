-- What people say on a card of their team's board (src/core/postgres/team-board.ts, docs/postgres-team-board.md).
-- Only adds a table. A comment is its card's: it goes when the card or the team is deleted.

-- Without a person once whoever wrote it had their data deleted for good: the words stay with the team.
CREATE TABLE team_card_comments (
  id text PRIMARY KEY,
  card_id text NOT NULL REFERENCES team_cards (id) ON DELETE CASCADE,
  person_id text REFERENCES people (id),
  text text NOT NULL CHECK (length(text) BETWEEN 1 AND 2000),
  created_at bigint NOT NULL,
  edited_at bigint
);
CREATE INDEX team_card_comments_by_card ON team_card_comments (card_id, created_at, id);
-- For the names of who left, looked up by person (src/core/postgres/former-names.ts).
CREATE INDEX team_card_comments_by_person ON team_card_comments (person_id);
