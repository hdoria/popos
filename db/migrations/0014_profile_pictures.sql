-- A small data URL on the same profile as the display name. NULL removes it.
ALTER TABLE people ADD COLUMN picture text CHECK (length(picture) BETWEEN 1 AND 40000);
