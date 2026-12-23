-- The outside services an administrator connects for the agents (src/core/postgres/connectors.ts, docs/adr/0011):
-- remote MCP servers, their tools and which agent may use each. With no row here, agents answer exactly as before.

CREATE TABLE connectors (
  id text PRIMARY KEY,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  -- The catalog's entry it came from; unset for one added by its address.
  catalog text CHECK (catalog ~ '^[a-z0-9-]{1,40}$'),
  -- Its scheme, host and port. The whole address may carry a secret, so it is in the seal.
  origin text NOT NULL CHECK (length(origin) BETWEEN 8 AND 300),
  auth text NOT NULL CHECK (auth IN ('none', 'token', 'oauth')),
  -- review: a restored copy, until an administrator checks it. signin: the service ended the sign-in.
  status text NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'review', 'signin')),
  -- The address and what signs in to it, sealed under the server's own key, which the database never holds.
  sealed text NOT NULL CHECK (length(sealed) BETWEEN 1 AND 131072),
  -- How many of the service's tools were not kept: malformed, or past a limit.
  left_out integer NOT NULL DEFAULT 0 CHECK (left_out >= 0),
  created_at bigint NOT NULL,
  checked_at bigint NOT NULL
);
CREATE UNIQUE INDEX connectors_name_key ON connectors (lower(name));

-- What the service offered when it was last checked. reads: it only reads, on a clear sign; anything else writes.
CREATE TABLE connector_tools (
  connector_id text NOT NULL REFERENCES connectors (id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 128),
  description text NOT NULL CHECK (length(description) <= 1000),
  input_schema jsonb NOT NULL,
  reads boolean NOT NULL,
  PRIMARY KEY (connector_id, name)
);

-- What each agent may do with it. No row: nothing.
CREATE TABLE connector_access (
  connector_id text NOT NULL REFERENCES connectors (id) ON DELETE CASCADE,
  agent_id text NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
  level text NOT NULL CHECK (level IN ('read', 'write')),
  granted_at bigint NOT NULL,
  PRIMARY KEY (connector_id, agent_id)
);
CREATE INDEX connector_access_by_agent ON connector_access (agent_id);
