// The built server (out/) with an agents' computer connected: its link always has
// a question open there, and that must not keep the server from stopping as it
// should. The link is the real one, and its box only an object
// (helpers/fake-box.ts). Needs `npm run build` and Docker: runs only with
// POSTGRES_PROOF=1.
import { request } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { PostgresComputers } from "../src/core/postgres/computers";
import { Runners } from "../src/core/runners/runners.ts";
import { serve } from "../src/runner/serve.ts";
import { WIRE } from "../src/runner/wire.ts";
import { builtServer, builtServerReady } from "./helpers/built-server";
import type { BuiltServer } from "./helpers/built-server";
import { FakeBox } from "./helpers/fake-box";

let server: BuiltServer;
const stop = new AbortController();
let link: Promise<void> | undefined;
let key = "";

describe.skipIf(!builtServerReady)("a server with a computer connected", () => {
  beforeAll(async () => {
    server = await builtServer("Pomar");
    server.command("owner", "Ana Prado");
    await server.start({});
  }, 300_000);

  afterAll(async () => {
    stop.abort();
    await link;
    await server?.clean();
  }, 120_000);

  it("stops at once, with everything put away", async () => {
    const { rows } = await server.admin.query<{ id: string }>(
      "SELECT id FROM people WHERE role = 'owner'"
    );
    const made = new PostgresComputers(server.admin, {
      runners: new Runners(),
      server: server.url,
    });
    ({ key } = await made.add(rows[0]?.id ?? "", "Main"));
    const said: string[] = [];
    link = serve({
      boxes: [new FakeBox("1")],
      key,
      say: (line) => {
        said.push(line);
      },
      signal: stop.signal,
      url: new URL(server.url),
    });
    await vi.waitFor(
      () => {
        expect(said).toContain("Connected to the server");
      },
      { timeout: 20_000 }
    );
    // 1 is what it says when it gives up on closing, after 20 seconds.
    await expect(server.stop()).resolves.toBe(0);
    // Nor did it wait for the time when it cuts what is still open.
    expect(server.log()).not.toContain("stopping: closed");
  }, 60_000);

  it("stops by itself with requests that never end", async () => {
    await server.start({});
    const begun = ["/runner/next", "/sign-in"].map((path) => {
      const req = request(new URL(path, server.url), {
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
          origin: server.url,
          [WIRE.who]: "mine",
        },
        method: "POST",
      });
      req.on("error", () => {});
      req.write("{");
      return req;
    });
    // Nothing says that a body is being waited for.
    await sleep(1000);
    await expect(server.stop()).resolves.toBe(0);
    expect(server.log()).toContain("stopping: closed 2 connection(s)");
    for (const req of begun) {
      req.destroy();
    }
  }, 60_000);

  it("ends what it is working on first, whatever else it is told", async () => {
    await server.start({});
    const from = server.log().length;
    const holder = await server.admin.connect();
    await holder.query("BEGIN");
    await holder.query("LOCK TABLE invites IN ACCESS EXCLUSIVE MODE");
    const joining = fetch(new URL("/join", server.url), {
      body: JSON.stringify({ code: "nobodys", name: "Rui" }),
      headers: { "content-type": "application/json", origin: server.url },
      method: "POST",
    });
    await vi.waitFor(
      async () => {
        const { rows } = await holder.query(
          "SELECT 1 FROM pg_locks WHERE relation = 'invites'::regclass AND NOT granted"
        );
        expect(rows).toHaveLength(1);
      },
      { timeout: 10_000 }
    );
    const stopped = server.stop();
    await sleep(500);
    server.signal();
    // Past the time when what never ends is cut.
    await sleep(11_000);
    await holder.query("ROLLBACK");
    holder.release();
    const { headers, status } = await joining;
    expect(status).toBe(400);
    // Nothing more is sent where the server is about to close.
    expect(headers.get("connection")).toBe("close");
    await expect(stopped).resolves.toBe(0);
    expect(server.log().slice(from)).not.toContain("stopping: closed");
  }, 60_000);
});
