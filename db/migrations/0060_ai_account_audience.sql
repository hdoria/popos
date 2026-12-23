-- Whose subscription an account is and who it answers (docs/adr/0012). The person who signed in to it is its owner,
-- and it answers them alone until they say otherwise.
ALTER TABLE ai_accounts
  ADD COLUMN owner text,
  ADD COLUMN audience text NOT NULL DEFAULT 'owner' CHECK (audience IN ('owner', 'everyone'));

-- The accounts already here: whoever finished its last sign-in, from the line every sign-in left in the history. One
-- nobody signed in to, or whose person was removed, has no owner to be given and goes. The server deletes its folder
-- when it starts, and an agent that named it says it can't answer.
UPDATE ai_accounts a SET owner = (
  SELECT s.person_id FROM activity s
  WHERE s.target = a.id AND s.kind IN ('ai.account_connected', 'ai.account_signed_in')
  ORDER BY s.at DESC, s.id DESC LIMIT 1
);
DELETE FROM ai_accounts a
  WHERE NOT EXISTS (SELECT 1 FROM people p WHERE p.id = a.owner AND p.removed_at IS NULL);
ALTER TABLE ai_accounts ALTER COLUMN owner SET NOT NULL;
ALTER TABLE ai_accounts ADD CONSTRAINT ai_accounts_owner_fkey FOREIGN KEY (owner) REFERENCES people (id);

-- What an agent says to whoever its account doesn't answer.
ALTER TABLE agent_replies DROP CONSTRAINT agent_replies_reason_check;
ALTER TABLE agent_replies ADD CONSTRAINT agent_replies_reason_check CHECK (reason IN (
  'not-configured', 'timeout', 'rate-limited', 'unavailable', 'rejected', 'refusal', 'incomplete', 'empty', 'network',
  'interrupted', 'revoked', 'provider-unavailable', 'files-unsupported', 'signed-out', 'plan-limit', 'program-missing',
  'account-managed', 'account-private'
));
