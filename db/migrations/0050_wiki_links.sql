-- A shared link is a copy of the page text. Reading it again never contacts the site.
ALTER TABLE wiki_sources
  ADD COLUMN url text,
  DROP CONSTRAINT wiki_sources_kind_check,
  ADD CONSTRAINT wiki_sources_kind_check CHECK (kind IN ('note', 'file', 'link')),
  ADD CONSTRAINT wiki_sources_link CHECK ((kind = 'link') = (url IS NOT NULL)),
  ADD CONSTRAINT wiki_sources_url_check CHECK (length(url) BETWEEN 1 AND 4000);
