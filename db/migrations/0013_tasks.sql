-- A person's to-do list. Ordering is local to the owner, including equal positions.
CREATE TABLE tasks (
  id text PRIMARY KEY,
  owner text NOT NULL REFERENCES people (id) ON DELETE CASCADE,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  notes text CHECK (length(notes) <= 8000),
  agent_id text REFERENCES agents (id),
  conversation_id text REFERENCES conversations (id),
  due_at bigint CHECK (due_at > 0 AND due_at <= 8640000000000000),
  position double precision NOT NULL CHECK (position > '-Infinity' AND position < 'Infinity'),
  created_at bigint NOT NULL
);
CREATE INDEX tasks_by_owner ON tasks (owner, position, created_at, id);

-- A retry knows the task id before it knows the DM. Page-supplied ids cannot contain a space.
CREATE UNIQUE INDEX message_receipts_by_task ON message_receipts (person_id, client_id)
  WHERE client_id LIKE 'task %';
