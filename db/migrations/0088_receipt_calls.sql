-- What a round of a reply asked for when it was more than one tool at once (src/core/postgres/reply-lookups.ts): the
-- name of each, in order, and whether its arguments made sense. Never what it looked for. One tool or none stays as it
-- was, in `tool` and `status`, and so does every receipt from before this. What the round used is still counted once.
ALTER TABLE reply_receipts ADD COLUMN calls jsonb,
  ADD CONSTRAINT reply_receipts_calls_check CHECK (calls IS NULL OR (jsonb_typeof(calls) = 'array' AND tool IS NULL));
