// The one place that makes a pool of connections to an installation's PostgreSQL (test/postgres-pool.test.ts holds
// the rest of src/ to it). A lost connection tells it by an event, and one nobody listens to ends the process. pg's
// pool listens to its idle connections only, so each connection gets a listener of its own here, at the server's
// start as much as while it runs.
import { Pool } from "pg";
import type { PoolClient, PoolConfig } from "pg";

const REPEAT_MS = 60_000;
const NO_CODE = "no code given";

// What PostgreSQL says when it ends a session or takes none, and what the network says of a connection. Not all of
// class 08: 08P01 is also a query given the wrong number of values, and leaves the connection up.
const CONNECTION_CODE =
  /^(?:0800[01346]|57P0[1-5]|25P0[34]|EAI_AGAIN|ECONNABORTED|ECONNREFUSED|ECONNRESET|EHOSTDOWN|EHOSTUNREACH|ENETDOWN|ENETUNREACH|ENOTFOUND|EPIPE|ETIMEDOUT)$/u;

// The code each pool last lost a connection with while someone had it.
const lostInUse = new WeakMap<Pool, string>();

function codeOf(error: unknown): string | undefined {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? error.code
      : undefined;
  return typeof code === "string" && /^[A-Z0-9_]{1,24}$/u.test(code)
    ? code
    : undefined;
}

// Only the code: the error's own words can carry a query, an address or a name. A database that restarts drops every
// connection at once, so the same line comes at most once a minute.
function reporter(): (code: string) => void {
  const said = new Map<string, number>();
  return (code) => {
    const now = performance.now();
    const last = said.get(code);
    if (last === undefined || now - last >= REPEAT_MS) {
      said.set(code, now);
      // oxlint-disable-next-line no-console -- the server's log is its output
      console.error("[server] lost a connection to PostgreSQL:", code);
    }
  };
}

export function openPool(connection: PoolConfig): Pool {
  const pool = new Pool({ connectionTimeoutMillis: 5000, ...connection });
  const say = reporter();
  const lost = new WeakMap<PoolClient, string>();
  // The first to tell has the reason: the end of the session comes after it, as another error without a code.
  const lose = (client: PoolClient, error: unknown): void => {
    if (!lost.has(client)) {
      const code = codeOf(error) ?? NO_CODE;
      lost.set(client, code);
      say(code);
    }
  };
  const heard = (client: PoolClient, said: unknown): void => {
    if (CONNECTION_CODE.test(codeOf(said) ?? "")) {
      lose(client, said);
    }
  };
  pool.on("connect", (client) => {
    client.on("error", (error) => {
      lose(client, error);
    });
    // The connection's own error comes without the reason when a statement was running, which takes it, and when
    // PostgreSQL crashed or was stopped at once, which says it in a notice.
    client.connection.on("errorMessage", (error: unknown) => {
      heard(client, error);
    });
    client.on("notice", (notice) => {
      heard(client, notice);
    });
  });
  pool.on("error", () => {
    // An idle connection lost is replaced on next use, and its own listener has told it already.
  });
  pool.on("release", (_error, client) => {
    const code = lost.get(client);
    if (code !== undefined) {
      lostInUse.set(pool, code);
    }
  });
  return pool;
}

// What the connection was lost with when `error` came of that, else undefined. After a connection is lost between two
// statements, the next one says only that it's "not queryable": the reason is what the pool heard. For a pool that
// does one thing at a time, as at the server's start.
export function whyLost(pool: Pool, error: unknown): string | undefined {
  const code = codeOf(error);
  if (code === undefined) {
    return lostInUse.get(pool);
  }
  return CONNECTION_CODE.test(code) ? code : undefined;
}
