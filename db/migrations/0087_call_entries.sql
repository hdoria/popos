-- Each time someone comes into a call has an id of its own, which the page that asked for it uses to reach the media and
-- to leave (docs/postgres-calls.md). A page whose place was taken, by another tab or device, has an old one: it neither
-- comes back nor takes the new one out. No server offered calls before this, so nobody is in one.
ALTER TABLE call_people ADD COLUMN entry text;
ALTER TABLE call_people ADD CONSTRAINT call_people_entry CHECK ((entry IS NULL) = (joined_at IS NULL));
