// How many times one address may come back from the company's provider
// (docs/adr/0014), without a database or a provider: only the door. The whole
// way is test/postgres-company-web.test.ts, on the built server.
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

import { Pool } from "pg";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { OidcProviders } from "../src/core/oidc/provider";
import { PostgresCompanySignIn } from "../src/core/postgres/company-sign-in";
import type { CameBack } from "../src/core/postgres/company-sign-in";
import { sealer } from "../src/core/postgres/sealing";
import { DEFAULT_PAGE_BRAND } from "../src/server/brand";
import {
  COMPANY_CALLBACK,
  companySignIn,
} from "../src/server/company-sign-in-http";
import type { Here } from "../src/server/company-sign-in-http";
import { Doors } from "../src/server/guard";

const company = new PostgresCompanySignIn(new Pool(), {
  callback: `https://popos.example.com${COMPANY_CALLBACK}`,
  providers: new OidcProviders({ fetch, internal: [] }),
  sealer: sealer(Buffer.alloc(32), "installation", "test"),
});
const comeBack = vi.spyOn(company, "back");

// How long the database takes to say whose browser it is.
let lookup = 0;
// The folder the server answers in.
let base = "/";
const server = createServer((req, res) => {
  void companySignIn({
    door: {
      base,
      brand: DEFAULT_PAGE_BRAND,
      company,
      doors,
      langOf: () => "en",
      linked: () => {
        // Nobody links here.
      },
      me: async () => await sleep<Here | undefined>(lookup),
    },
    ip: "203.0.113.7",
    req,
    res,
    url: new URL(req.url ?? "/", "http://popos.test"),
  });
});
let doors = new Doors();

const burst = async (times: number): Promise<number[]> => {
  const at = server.address();
  if (at === null || typeof at === "string") {
    throw new Error("the server is not listening");
  }
  return await Promise.all(
    Array.from({ length: times }, async () => {
      const answer = await fetch(
        `http://127.0.0.1:${at.port}${COMPANY_CALLBACK}`
      );
      return answer.status;
    })
  );
};
const waiting = (statuses: number[]): number =>
  statuses.filter((status) => status === 429).length;

beforeEach(async () => {
  base = "/";
  doors = new Doors();
  comeBack.mockReset();
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
});
afterEach(async () => {
  await new Promise((resolve) => {
    server.close(resolve);
  });
});

const REFUSED: CameBack = { problem: "refused", status: "failed" };

test.each([0, 50])(
  "lets twenty made-up codes through and no more, when they come together and the database takes %i ms",
  async (ms) => {
    lookup = ms;
    comeBack.mockImplementation(async () => await sleep(20, REFUSED));
    expect(waiting(await burst(60))).toBe(40);
    expect(comeBack).toHaveBeenCalledTimes(20);
    // And it keeps waiting.
    expect(waiting(await burst(3))).toBe(3);
    expect(comeBack).toHaveBeenCalledTimes(20);
  }
);

test("doesn't hold it against an address that the provider is down", async () => {
  lookup = 0;
  comeBack.mockImplementation(
    async () => await sleep(1, { problem: "unreachable", status: "failed" })
  );
  await burst(15);
  await burst(15);
  expect(waiting(await burst(1))).toBe(0);
  expect(comeBack).toHaveBeenCalledTimes(31);
});

test.each(["/", "/os/"])(
  "keeps the key of who came in for the folder %s alone",
  async (folder) => {
    base = folder;
    lookup = 0;
    comeBack.mockResolvedValue({ key: "key-3", status: "in" });
    const at = server.address();
    if (at === null || typeof at === "string") {
      throw new Error("the server is not listening");
    }
    const answer = await fetch(
      `http://127.0.0.1:${at.port}${COMPANY_CALLBACK}`,
      { redirect: "manual" }
    );
    expect(answer.status).toBe(303);
    expect(answer.headers.get("location")).toBe("../../");
    const [key] = answer.headers.getSetCookie();
    expect(key).toMatch(/^tucano=key-3; HttpOnly; SameSite=Lax; /u);
    expect(key).toContain(`; Path=${folder}; `);
  }
);
