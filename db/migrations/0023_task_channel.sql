-- A to-do can now name a channel as where it goes (tasks.conversation_id, a column since 0013, unset meaning the
-- agent's DM). The column stays nullable with no ON DELETE: a conversation is never deleted on PostgreSQL, and one that
-- were would have to settle its to-dos first. To-dos by destination, for that check and for looking them up.
CREATE INDEX tasks_by_conversation ON tasks (conversation_id) WHERE conversation_id IS NOT NULL;
