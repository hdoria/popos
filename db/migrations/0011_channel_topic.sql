-- Existing channels start without a topic. A private conversation never has one.
ALTER TABLE conversations ADD COLUMN topic text
  CONSTRAINT conversations_topic_check CHECK (topic IS NULL OR (kind = 'channel' AND NOT pair AND length(topic) BETWEEN 1 AND 500));
