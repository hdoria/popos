-- QR-linked numbers in this installation. Pairing data, credentials and
-- device sessions live in separate schemas, outside the application tables.
CREATE TABLE whatsapp_numbers (
  id text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  description text NOT NULL CHECK (length(description) <= 300),
  phone text,
  settings jsonb NOT NULL,
  created_at bigint NOT NULL
);

-- Only one-to-one conversations. A contact may be known before its first
-- message, and the oldest delivery can be known without retaining its text.
CREATE TABLE whatsapp_chats (
  number_id text NOT NULL REFERENCES whatsapp_numbers (id) ON DELETE CASCADE,
  id text NOT NULL CHECK (id ~ '^[^@[:space:]]+@(s[.]whatsapp[.]net|lid)$'),
  name text NOT NULL DEFAULT '',
  phone text,
  last_at bigint,
  inbound_at bigint,
  anchor jsonb,
  PRIMARY KEY (number_id, id)
);

-- A grant can precede the chat or cover all chats. One agent at most
-- answers each scope. Other agents can read it.
CREATE TABLE whatsapp_access (
  number_id text NOT NULL REFERENCES whatsapp_numbers (id) ON DELETE CASCADE,
  agent_id text NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
  chat text NOT NULL CHECK (chat = '*' OR chat ~ '^[^@[:space:]]+@(s[.]whatsapp[.]net|lid)$'),
  level text NOT NULL CHECK (level IN ('read', 'reply')),
  send text NOT NULL CHECK (send IN ('ask', 'auto')),
  PRIMARY KEY (number_id, agent_id, chat)
);
CREATE UNIQUE INDEX whatsapp_one_answerer ON whatsapp_access (number_id, chat) WHERE level = 'reply';
CREATE INDEX whatsapp_access_by_agent ON whatsapp_access (agent_id);

-- The external id is unique only within a number and chat. Arrival order
-- breaks ties when several messages have the same timestamp.
CREATE TABLE whatsapp_messages (
  number_id text NOT NULL,
  chat text NOT NULL,
  id text NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  from_me boolean NOT NULL,
  text text NOT NULL,
  at bigint NOT NULL,
  agent_id text REFERENCES agents (id),
  first_contact boolean NOT NULL DEFAULT false,
  media text CHECK (media IN ('image', 'audio', 'video', 'document', 'sticker')),
  quoted_id text,
  quoted_text text,
  edited boolean NOT NULL DEFAULT false,
  deleted boolean NOT NULL DEFAULT false,
  PRIMARY KEY (number_id, chat, id),
  FOREIGN KEY (number_id, chat) REFERENCES whatsapp_chats (number_id, id) ON DELETE CASCADE
);
CREATE INDEX whatsapp_messages_by_chat ON whatsapp_messages (number_id, chat, at, seq);
CREATE INDEX whatsapp_messages_by_number ON whatsapp_messages (number_id, at);
CREATE INDEX whatsapp_messages_by_time ON whatsapp_messages (at);

CREATE TABLE whatsapp_events (
  number_id text NOT NULL REFERENCES whatsapp_numbers (id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('reaction', 'edit')),
  at bigint NOT NULL
);
CREATE INDEX whatsapp_events_by_number ON whatsapp_events (number_id, kind, at);
