-- What an agent is and how it looks (src/shared/agents.ts AgentLook). Every agent there is keeps its look: no role,
-- and with no look of its own, the color made from its id and the plain face.
ALTER TABLE agents
  ADD COLUMN role text NOT NULL DEFAULT '' CHECK (length(role) <= 80),
  ADD COLUMN look jsonb CHECK (jsonb_typeof(look) = 'object' AND length(look::text) <= 8000);

ALTER TABLE agents DROP CONSTRAINT agents_instructions_check;
ALTER TABLE agents ADD CONSTRAINT agents_instructions_check CHECK (length(instructions) <= 50000);
