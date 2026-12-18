-- What a chat's opening reads to page each conversation (src/core/postgres/opening.ts), without walking a
-- conversation's whole history or every message of the installation.

-- The newest messages outside threads of a conversation, in the order the opening pages them.
CREATE INDEX messages_timeline ON messages (conversation_id, at DESC, seq DESC) WHERE thread_id IS NULL;
-- The newest replies of a conversation, with their thread.
CREATE INDEX messages_recent_replies ON messages (conversation_id, at DESC, thread_id) WHERE thread_id IS NOT NULL;
-- The replies of a thread.
CREATE INDEX messages_by_thread ON messages (thread_id) WHERE thread_id IS NOT NULL;
-- The requests routines made in a conversation.
CREATE INDEX messages_routine_asks ON messages (conversation_id, at) WHERE author_kind = 'routine';
