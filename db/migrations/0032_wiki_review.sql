-- One review per installation, including the time of a review with no findings.
CREATE TABLE wiki_review_state (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  at bigint NOT NULL
);

-- A review replaces the open findings. A dismissal follows the issue's key across
-- reviews. An id identifies only the particular finding the person saw.
CREATE TABLE wiki_findings (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  key text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('broken', 'missing', 'orphan', 'log')),
  pages text[] NOT NULL,
  text text NOT NULL,
  name text,
  dismissed boolean NOT NULL DEFAULT false
);
