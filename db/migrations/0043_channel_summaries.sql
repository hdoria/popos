-- The first source bounds who can read a generated summary, including after manual edits.
-- A first manual draft has no message sequence. Remember the memberships it was written for.
CREATE TABLE channel_summaries (
  channel_id text PRIMARY KEY REFERENCES conversations (id) ON DELETE CASCADE,
  body text NOT NULL CHECK (length(body) <= 20000),
  updated_at bigint NOT NULL,
  until_at bigint,
  covered_ids text[],
  origin_at bigint NOT NULL,
  origin_seq bigint,
  manual_members jsonb
);
