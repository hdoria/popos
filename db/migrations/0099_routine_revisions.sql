-- A run of a routine ends when the routine is turned off, or changes what the run answers (docs/postgres-routines.md,
-- "Changed while it runs").
--
-- How many times that happened to it since it was made, or since this migration.
ALTER TABLE routines ADD COLUMN revision integer NOT NULL DEFAULT 0;

-- Which of those a run's request is of. Apart from routine_run, which goes to the page. Null in a run from before, which
-- counts as 0: no routine had changed since.
ALTER TABLE messages ADD COLUMN routine_revision integer;
