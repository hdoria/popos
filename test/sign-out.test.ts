// The desktop app's side of signing out (src/main/sign-out.ts), against a
// stand-in server on loopback: only an answer about the key itself counts.
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";

import { afterEach, describe, expect, it } from "vitest";

import { signOut } from "../src/main/sign-out";
import { KEY_ENDED } from "../src/shared/sign-out";

const KEY = `p_${"k".repeat(43)}`;

interface Asked {
  cookie: string | undefined;
  method: string | undefined;
  url: string | undefined;
}
const asked: Asked[] = [];
const servers: Server[] = [];

async function serverThat(
  answers: (res: ServerResponse) => void
): Promise<string> {
  const server = createServer((req: IncomingMessage, res) => {
    asked.push({
      cookie: req.headers.cookie,
      method: req.method,
      url: req.url,
    });
    answers(res);
  });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (typeof address !== "object" || address === null) {
    throw new Error("The stand-in server has no address");
  }
  return `http://127.0.0.1:${address.port}`;
}

const says =
  (status: number, headers: Record<string, string> = {}) =>
  (res: ServerResponse): void => {
    res.writeHead(status, headers).end();
  };

afterEach(async () => {
  asked.length = 0;
  await Promise.all(
    servers.splice(0).map(async (server) => {
      server.closeAllConnections();
      await new Promise((resolve) => {
        server.close(resolve);
      });
    })
  );
});

describe("signing this computer out of a server", () => {
  it.each([
    { answer: "ended the key", status: 204 },
    { answer: "knows no such key", status: 401 },
  ])("is done when the server $answer", async ({ status }) => {
    const origin = await serverThat(says(status, { [KEY_ENDED]: "yes" }));
    await expect(signOut(origin, KEY)).resolves.toBeTruthy();
    // The key goes in the cookie, never in the address.
    expect(asked).toStrictEqual([
      { cookie: `tucano=${KEY}`, method: "POST", url: "/sign-out" },
    ]);
  });

  it.each([
    { from: "a network's own sign-in page", status: 200 },
    { from: "a proxy that answers every address the same", status: 204 },
    { from: "a proxy that wants its own password", status: 401 },
    { from: "a server that refuses the request", status: 403 },
    { from: "an address with too many wrong keys", status: 429 },
    { from: "a server from before this address, or no database", status: 503 },
  ])("stays in doubt on $status, from $from", async ({ status }) => {
    const origin = await serverThat(says(status));
    await expect(signOut(origin, KEY)).resolves.toBeFalsy();
  });

  it("takes the key nowhere else", async () => {
    const elsewhere = await serverThat(says(204, { [KEY_ENDED]: "yes" }));
    const origin = await serverThat(says(307, { location: elsewhere }));
    await expect(signOut(origin, KEY)).resolves.toBeFalsy();
    expect(asked).toHaveLength(1);
  });

  it("stays in doubt when nobody answers, or not in time", async () => {
    const silent = await serverThat((res) => {
      res.setHeader("x-never", "sent");
    });
    await expect(signOut(silent, KEY, fetch, 50)).resolves.toBeFalsy();
    const closed = await serverThat(says(204));
    const server = servers.pop();
    await new Promise((resolve) => {
      server?.close(resolve);
    });
    await expect(signOut(closed, KEY)).resolves.toBeFalsy();
  });
});
