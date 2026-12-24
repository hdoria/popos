// The server's side of signing out (src/server/sign-out.ts), over loopback and
// without a database: only the device that asks, only by POST, never for
// another site's page. With PostgreSQL it is in test/postgres-web-server.test.ts.
import { createServer } from "node:http";
import type { Server } from "node:http";

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { keyEndedBefore, SignOut } from "../src/server/sign-out";
import { KEY_ENDED } from "../src/shared/sign-out";

const PERSON = "ana";
const DEVICE = `d_${"a".repeat(43)}`;
const remove =
  vi.fn<
    (person: string, id: unknown, now?: number, by?: string) => Promise<boolean>
  >();
const closeDevice = vi.fn<(person: string, device: string) => void>();
let device: string | undefined;
let isKnown = true;
let server: Server;
let origin = "";

beforeAll(async () => {
  const signOut = new SignOut({ remove }, { closeDevice });
  server = createServer((req, res) => {
    if (!isKnown) {
      keyEndedBefore(res);
      return;
    }
    signOut.handle({ device, personId: PERSON, req, res }).catch(() => {
      res.writeHead(503).end();
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (typeof address !== "object" || address === null) {
    throw new Error("The server has no address");
  }
  origin = `http://127.0.0.1:${address.port}`;
});

beforeEach(() => {
  device = DEVICE;
  isKnown = true;
  remove.mockReset().mockResolvedValue(true);
  closeDevice.mockReset();
});

afterAll(async () => {
  await new Promise((resolve) => {
    server.close(resolve);
  });
});

const ask = async (
  headers: Record<string, string> = {},
  method = "POST"
): Promise<Response> => await fetch(`${origin}/sign-out`, { headers, method });

describe("POST /sign-out", () => {
  it("ends the device that asks, its known browser and its open lines", async () => {
    const answer = await ask({ origin });
    expect(answer.status).toBe(204);
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect(answer.headers.has(KEY_ENDED)).toBeTruthy();
    // By nobody in particular: taken out "by itself", its browser would still
    // count as one the person signs in from (known-browsers.ts).
    expect(remove.mock.calls).toStrictEqual([[PERSON, DEVICE]]);
    expect(closeDevice.mock.calls).toStrictEqual([[PERSON, DEVICE]]);
  });

  it("answers the same when another request ended the key first", async () => {
    remove.mockResolvedValue(false);
    const answer = await ask();
    expect(answer.status).toBe(204);
    expect(answer.headers.has(KEY_ENDED)).toBeTruthy();
  });

  it("says so too of a key that opened nothing already", async () => {
    isKnown = false;
    const answer = await ask();
    expect(answer.status).toBe(401);
    expect(answer.headers.has(KEY_ENDED)).toBeTruthy();
    expect(remove).not.toHaveBeenCalled();
  });

  it.each([
    { headers: { origin: "https://elsewhere.example" }, status: 403 },
    { method: "GET", status: 405 },
  ])("refuses with $status, and ends nothing", async (asked) => {
    const answer = await ask(asked.headers, asked.method);
    expect(answer.status).toBe(asked.status);
    expect(answer.headers.has(KEY_ENDED)).toBeFalsy();
    expect(remove).not.toHaveBeenCalled();
    expect(closeDevice).not.toHaveBeenCalled();
  });

  it("refuses a request that names no device", async () => {
    device = undefined;
    const { status } = await ask();
    expect(status).toBe(400);
    expect(remove).not.toHaveBeenCalled();
  });

  it("says it failed, and closes nothing, when the database does", async () => {
    remove.mockRejectedValue(new Error("connection lost"));
    const answer = await ask();
    expect(answer.status).toBe(503);
    expect(answer.headers.has(KEY_ENDED)).toBeFalsy();
    expect(closeDevice).not.toHaveBeenCalled();
  });
});
