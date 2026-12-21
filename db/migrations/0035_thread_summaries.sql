-- A summary belongs to the top-level message. An empty edit still has a version.
ALTER TABLE messages ADD COLUMN thread_summary text,
  ADD COLUMN thread_summary_at bigint,
  ADD COLUMN thread_summary_until bigint,
  ADD COLUMN thread_summary_through text,
  ADD CONSTRAINT messages_thread_summary CHECK (
    (thread_summary IS NULL AND thread_summary_at IS NULL AND thread_summary_until IS NULL) OR
    (thread_id IS NULL AND thread_summary IS NOT NULL AND thread_summary_at IS NOT NULL AND
      thread_summary_until IS NOT NULL AND length(thread_summary) <= 20000)
  );
