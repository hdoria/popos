-- The calls in progress, and the ones whose media room is not confirmed gone yet (src/core/postgres/calls.ts,
-- docs/postgres-calls.md). A call that ended and whose room is gone leaves no row: a missed one is a line in the
-- conversation.
--
-- `opening`: its room is being made, and nobody was told of it. `ending`: it is over for everyone, and the conversation
-- takes no other until its room is confirmed gone.
CREATE TABLE calls (
  id text PRIMARY KEY,
  -- One per conversation. A deleted conversation leaves the row, whose room still has to go.
  conversation_id text UNIQUE REFERENCES conversations (id) ON DELETE SET NULL,
  state text NOT NULL CHECK (state IN ('opening', 'open', 'ending')),
  started_by text NOT NULL REFERENCES people (id),
  started_at bigint NOT NULL,
  CONSTRAINT calls_somewhere CHECK (conversation_id IS NOT NULL OR state = 'ending')
);

-- Who is in a call, or is being called. Whoever left, declined or didn't answer has no row.
CREATE TABLE call_people (
  call_id text NOT NULL REFERENCES calls (id) ON DELETE CASCADE,
  person_id text NOT NULL REFERENCES people (id),
  joined_at bigint,
  rings_until bigint,
  -- The device they are in it with: one at a time.
  device text,
  PRIMARY KEY (call_id, person_id),
  CONSTRAINT call_people_joined_or_ringing CHECK ((joined_at IS NULL) <> (rings_until IS NULL)),
  CONSTRAINT call_people_device CHECK (device IS NULL OR joined_at IS NOT NULL)
);
