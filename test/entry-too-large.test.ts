// The forms someone sends before signing in, past their limit: a one-time code,
// the email's and the company's account. They hear at once that it is too big,
// and little more of it is read. The invite's form is in
// test/postgres-web-server.test.ts, on the server itself.
import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";

import { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OidcProviders } from "../src/core/oidc/provider";
import { PostgresCompanySignIn } from "../src/core/postgres/company-sign-in";
import { PostgresPeople } from "../src/core/postgres/people";
import { sealer } from "../src/core/postgres/sealing";
import { DEFAULT_PAGE_BRAND } from "../src/server/brand";
import { companySignIn } from "../src/server/company-sign-in-http";
import type { CompanyDoor, Here } from "../src/server/company-sign-in-http";
import { Doors, MAX_FAILS } from "../src/server/guard";
import { pairPost } from "../src/server/pair-http";
import type { PairDoor } from "../src/server/pair-http";
import { signInPost } from "../src/server/sign-in-http";
import { nothing, sender } from "./helpers/slow-sender";

const KB = 1024;
const MB = 1024 * KB;
const IP = "203.0.113.7";
const KEY = `p_${"k".repeat(43)}`;
const CODE = "c".repeat(24);

const pool = new Pool();
const company = new PostgresCompanySignIn(pool, {
  callback: "https://popos.example.com/sign-in/company/callback",
  people: new PostgresPeople(pool),
  providers: new OidcProviders({ fetch, internal: [] }),
  sealer: sealer(Buffer.alloc(32), "installation", "test"),
});
vi.spyOn(company, "join").mockResolvedValue({ status: "gone" });

let doors = new Doors();
// Nobody is signed in on the browser that asks.
const browser: { here?: Here } = {};
const everyDoor = {
  base: "/",
  brand: DEFAULT_PAGE_BRAND,
  langOf: () => "en" as const,
  me: async () => await Promise.resolve(browser.here),
};
const codeDoor = {
  base: "/",
  codes: {
    peek: vi.fn<PairDoor["codes"]["peek"]>(),
    spend: (code: unknown) => (code === CODE ? { person: null } : undefined),
  },
  mint: async () => await Promise.resolve(KEY),
  nameOf: vi.fn<PairDoor["nameOf"]>(),
  owner: () => "",
};
const companyDoor = {
  ...everyDoor,
  company,
  linked: vi.fn<CompanyDoor["linked"]>(),
};

async function answer(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://x");
  const visit = { ip: IP, req, res };
  if (url.pathname === "/pair") {
    await pairPost({ ...codeDoor, doors }, req, res, IP);
  } else if (url.pathname === "/sign-in") {
    await signInPost({ ...visit, door: { ...everyDoor, company: false } });
  } else {
    await companySignIn({ ...visit, door: { ...companyDoor, doors }, url });
  }
}

let server: Server;
// The connection of whoever asked last.
let asked: Socket | undefined;
let port = 0;
beforeEach(async () => {
  doors = new Doors();
  server = createServer((req, res) => {
    asked = req.socket;
    void answer(req, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const at = server.address();
  port = at !== null && typeof at === "object" ? at.port : 0;
});
afterEach(() => {
  vi.useRealTimers();
  server.closeAllConnections();
  server.close();
});

const APP = {
  accept: "application/json",
  "content-type": "application/json",
};
const PAGE = {
  accept: "text/html",
  "content-type": "application/x-www-form-urlencoded",
  origin: "http://x",
};

const post = async (path: string, body: string): Promise<number> => {
  const { status } = await fetch(`http://127.0.0.1:${port}${path}`, {
    body,
    headers: APP,
    method: "POST",
  });
  return status;
};
const pair = async (code: string): Promise<number> =>
  await post("/pair", JSON.stringify({ code }));

// `full`: what each answers to a form that is as big as it takes, and says nothing.
describe.each([
  { full: 410, headers: APP, max: 4 * KB, path: "/pair" },
  { full: 410, headers: PAGE, max: 4 * KB, path: "/pair" },
  { full: 503, headers: APP, max: 8 * KB, path: "/sign-in" },
  { full: 503, headers: PAGE, max: 8 * KB, path: "/sign-in" },
  {
    full: 403,
    headers: PAGE,
    max: 12 * KB,
    path: "/sign-in/company/link",
  },
  {
    full: 410,
    headers: PAGE,
    max: 12 * KB,
    path: "/sign-in/company/join",
  },
])("$path, sent as $headers.accept", ({ full, headers, max, path }) => {
  const sending = async (length: number) =>
    await sender(port, length, path, headers);

  it("takes a form as big as its limit, and nothing bigger", async () => {
    for (const [length, status] of [
      [max, full],
      [max + 1, 413],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      const { answered, socket } = await sending(length);
      socket.write(nothing(length));
      const said = new RegExp(`^HTTP/1\\.1 ${status} `, "u");
      // oxlint-disable-next-line no-await-in-loop -- the same
      await expect(answered()).resolves.toMatch(said);
      socket.destroy();
    }
  });

  it("says it is too big while it is still being sent, and ends in peace", async () => {
    const { answered, ended, socket } = await sending(128 * KB);
    socket.write(nothing(max + 1));
    const heard = await answered();
    expect(heard).toMatch(/^HTTP\/1\.1 413 /u);
    expect(heard).toMatch(/^connection: close\r$/imu);
    expect(heard).toMatch(/^x-content-type-options: nosniff\r$/imu);
    expect(socket.closed).toBeFalsy();
    socket.write(nothing(128 * KB - max - 1));
    await expect(ended()).resolves.toBe("");
  });

  it("is cut when it goes on", async () => {
    const { flood } = await sending(1024 * MB);
    await flood();
    // Of what it sent, the system itself held some more.
    expect(asked?.bytesRead).toBeLessThan(MB);
  });

  it("is cut when it stops half way, ten seconds later", async () => {
    vi.useFakeTimers({ toFake: ["clearTimeout", "setTimeout"] });
    const { answered, ended, socket } = await sending(128 * KB);
    socket.write(nothing(max + 1));
    await expect(answered()).resolves.toMatch(/^HTTP\/1\.1 413 /u);
    vi.advanceTimersByTime(9999);
    // One more round with the server, that would have shown it.
    const other = await sending(max);
    other.socket.write(nothing(max));
    await other.answered();
    expect(socket.closed).toBeFalsy();
    vi.advanceTimersByTime(1);
    await ended();
  });
});

describe("a form within its limit, or not", () => {
  it.each(["/pair", "/sign-in"])(
    "%s still says that it can't read what is no form at all",
    async (path) => {
      await expect(post(path, "{")).resolves.toBe(400);
    }
  );

  it("a code that is too big isn't held against whoever sent it", async () => {
    const big = Array.from({ length: MAX_FAILS + 1 }, () => "x".repeat(5 * KB));
    const answers = await Promise.all(big.map(pair));
    expect(new Set(answers)).toStrictEqual(new Set([413]));
    await expect(pair(CODE)).resolves.toBe(200);
  });
});
