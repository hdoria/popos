-- The person who issued the accepted invitation can dismiss its notice.
-- The invitation already records both people and the time of acceptance.
ALTER TABLE invites ADD COLUMN joined_notice_seen boolean NOT NULL DEFAULT false;
CREATE INDEX invites_joined_by_creator ON invites (created_by, used_at)
  WHERE used_at IS NOT NULL AND NOT joined_notice_seen;
