-- The team wiki on PostgreSQL (src/core/postgres/wiki.ts, docs/postgres-wiki.md): one wiki per installation, shared
-- by everyone signed in to it. Nothing is written here but by a person's own save, deletion or restoration: no
-- conversation, document, file, link or model feeds it. Pages are rows, never files.
--
-- A page is told from another by its key (wiki-rules.ts pageKey: the clean title, case folded), so two spellings of
-- one title are one page. `folded`: its title and text without accents, for the search. `links`: the pages its
-- text links to, as written; `link_keys`: their keys, for what links here. `hash`: what a save made on an older
-- copy is checked against. `summary`: its first line worth reading. `meta`: the keys a frontmatter block pasted
-- into a body brought along.
CREATE TABLE wiki_pages (
  key text PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 120),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  kind text NOT NULL CHECK (length(kind) BETWEEN 1 AND 60),
  body text NOT NULL CHECK (length(body) <= 1000000),
  summary text NOT NULL CHECK (length(summary) <= 200),
  meta jsonb NOT NULL CHECK (jsonb_typeof(meta) = 'object'),
  folded text NOT NULL,
  links text[] NOT NULL,
  link_keys text[] NOT NULL,
  hash text NOT NULL CHECK (length(hash) = 16),
  created_at bigint NOT NULL,
  created_by text NOT NULL REFERENCES people (id),
  updated_at bigint NOT NULL,
  updated_by text NOT NULL REFERENCES people (id),
  CONSTRAINT wiki_pages_title_bytes CHECK (octet_length(title) <= 200)
);
CREATE INDEX wiki_pages_by_update ON wiki_pages (updated_at);

-- Each page's history, by the page's key: kept when the page is deleted, and carried to its new key when it is
-- renamed. `body_before`/`body_after`: the text before and after (none before a creation, none after a deletion).
-- `renamed_from`: the title it had, on the edit that renamed it. `restored`: the edit put back an earlier version.
CREATE TABLE wiki_versions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  key text NOT NULL CHECK (length(key) BETWEEN 1 AND 120),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  kind text NOT NULL CHECK (length(kind) BETWEEN 1 AND 60),
  at bigint NOT NULL,
  person_id text NOT NULL REFERENCES people (id),
  action text NOT NULL CHECK (action IN ('create', 'edit', 'delete')),
  body_before text CHECK (length(body_before) <= 1000000),
  body_after text CHECK (length(body_after) <= 1000000),
  renamed_from text CHECK (length(renamed_from) <= 120),
  restored boolean NOT NULL DEFAULT false
);
CREATE INDEX wiki_versions_by_key ON wiki_versions (key, id);
CREATE INDEX wiki_versions_by_time ON wiki_versions (at, id);
