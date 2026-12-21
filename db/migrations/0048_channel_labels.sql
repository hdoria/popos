-- Keep a channel's display label separately from its unique #name.
-- Pair labels still come from the other participant on each read.
ALTER TABLE conversations ADD COLUMN label text
  CONSTRAINT conversations_label_check CHECK (label IS NULL OR (kind = 'channel' AND NOT pair AND length(label) BETWEEN 1 AND 200));
