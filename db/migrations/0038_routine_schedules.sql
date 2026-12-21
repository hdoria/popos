-- Keep the old days and time for routines created before schedules could hold several times or a date.
ALTER TABLE routines
  ADD COLUMN schedule jsonb,
  ADD CONSTRAINT routines_schedule_owner CHECK (schedule IS NULL OR owner IS NOT NULL);

CREATE INDEX routines_due ON routines (next_at, id) WHERE enabled AND next_at IS NOT NULL;

CREATE TABLE routine_watchers (
  routine_id text NOT NULL REFERENCES routines (id) ON DELETE CASCADE,
  person_id text NOT NULL REFERENCES people (id) ON DELETE CASCADE,
  PRIMARY KEY (routine_id, person_id)
);

-- A past run keeps its public label even if the person deletes the routine.
ALTER TABLE messages ADD COLUMN routine_run jsonb;
