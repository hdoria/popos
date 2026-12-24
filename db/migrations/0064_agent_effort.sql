-- How much an agent's model thinks before it answers (src/shared/effort.ts). Every agent there is keeps thinking
-- little, as all did.
ALTER TABLE agents
  ADD COLUMN effort text NOT NULL DEFAULT 'low' CHECK (effort IN ('low', 'medium', 'high'));
