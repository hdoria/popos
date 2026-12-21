-- Consent belongs only to this person's request in this agent's DM.
ALTER TABLE agent_replies ADD COLUMN shares_personal_docs boolean NOT NULL DEFAULT false;
