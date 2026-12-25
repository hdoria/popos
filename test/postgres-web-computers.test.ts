// The built server (out/) with an agents' computer connected: its link always has
// a question open there, and that must not keep the server from stopping as it
// should. The link is the real one, and its box only an object
// (helpers/fake-box.ts). Needs `npm run build` and Docker: runs only with
// POSTGRES_PROOF=1.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { PostgresComputers } from "../src/core/postgres/computers";
import { Runners } from "../src/core/runners/runners.ts";
import { serve } from "../src/runner/serve.ts";
import { builtServer, builtServerReady } from "./helpers/built-server";
import type { BuiltServer } from "./helpers/built-server";
import { FakeBox } from "./helpers/fake-box";

let server: BuiltServer;
const stop = new AbortController();
let link: Promise<void> | undefined;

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
    const { key } = await made.add(rows[0]?.id ?? "", "Main");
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
    const from = Date.now();
    // 1 is what it says when it gives up on closing, after 20 seconds.
    await expect(server.stop()).resolves.toBe(0);
    expect(Date.now() - from).toBeLessThan(15_000);
  }, 60_000);
});
