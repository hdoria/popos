// How many times one address may come back from the company's provider, or try to
// accept an invite (docs/adr/0014), without a database or a provider: only the
// door. The whole way is test/postgres-company-web.test.ts, on the built server.
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

import { Pool } from "pg";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { OidcProviders } from "../src/core/oidc/provider";
import { PostgresCompanySignIn } from "../src/core/postgres/company-sign-in";
import type { CameBack, Joined } from "../src/core/postgres/company-sign-in";
import { PostgresPeople } from "../src/core/postgres/people";
import { sealer } from "../src/core/postgres/sealing";
import { DEFAULT_PAGE_BRAND } from "../src/server/brand";
import {
  COMPANY_CALLBACK,
  companySignIn,
} from "../src/server/company-sign-in-http";
import type { Here } from "../src/server/company-sign-in-http";
import { Doors } from "../src/server/guard";

const pool = new Pool();
const company = new PostgresCompanySignIn(pool, {
  callback: `https://popos.example.com${COMPANY_CALLBACK}`,
  people: new PostgresPeople(pool),
  providers: new OidcProviders({ fetch, internal: [] }),
  sealer: sealer(Buffer.alloc(32), "installation", "test"),
});
const comeBack = vi.spyOn(company, "back");
const join = vi.spyOn(company, "join");

// How long the database takes to say whose browser it is, and who it says.
let lookup = 0;
let here: Here | undefined;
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
      me: async () => await sleep(lookup, here),
    },
    ip: "203.0.113.7",
    req,
    res,
    url: new URL(req.url ?? "/", "http://popos.test"),
  });
});
let doors = new Doors();

const answers = async (
  times: number,
  path: string,
  form?: Record<string, string>
): Promise<Response[]> => {
  const at = server.address();
  if (at === null || typeof at === "string") {
    throw new Error("the server is not listening");
  }
  const origin = `http://127.0.0.1:${at.port}`;
  return await Promise.all(
    Array.from(
      { length: times },
      async () =>
        await fetch(`${origin}${path}`, {
          redirect: "manual",
          ...(form === undefined
            ? {}
            : {
                body: new URLSearchParams(form),
                headers: { origin },
                method: "POST",
              }),
        })
    )
  );
};
const burst = async (
  times: number,
  path = COMPANY_CALLBACK,
  form?: Record<string, string>
): Promise<number[]> => {
  const all = await answers(times, path, form);
  return all.map(({ status }) => status);
};
const accept = async (times: number): Promise<number[]> =>
  await burst(times, "/sign-in/company/join", { name: "Ana", proof: "x" });
const waiting = (statuses: number[]): number =>
  statuses.filter((status) => status === 429).length;

beforeEach(async () => {
  base = "/";
  here = undefined;
  doors = new Doors();
  comeBack.mockReset();
  join.mockReset();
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

test.each([0, 50])(
  "counts invites that aren't one the same way, when the database takes %i ms",
  async (ms) => {
    lookup = ms;
    comeBack.mockImplementation(
      async () => await sleep(20, { status: "gone" } as const)
    );
    expect(waiting(await burst(60))).toBe(40);
    expect(comeBack).toHaveBeenCalledTimes(20);
    // Those are held back while the twenty are on their way; these, only if the
    // twenty counted.
    expect(waiting(await burst(3))).toBe(3);
    expect(comeBack).toHaveBeenCalledTimes(20);
  }
);

test.each([
  { status: "gone" },
  { status: "stale" },
  { status: "uninvited" },
  { error: "That name is taken", info: { role: "member" }, status: "again" },
  { info: { role: "member" }, proof: "sealed again", status: "changed" },
] satisfies Joined[])(
  "lets twenty tries at accepting an invite through when each ends $status",
  async (done) => {
    lookup = 20;
    join.mockImplementation(async () => await sleep(20, done));
    expect(waiting(await accept(60))).toBe(40);
    expect(join).toHaveBeenCalledTimes(20);
    // It is the count of the invite's own form: the way in stays open.
    expect(doors.blocked("join", "203.0.113.7")).toBeTruthy();
    expect(waiting(await burst(1))).toBe(0);
  }
);

test("asks someone new for their name, on a page only this browser can answer", async () => {
  lookup = 0;
  const secret = "the browser's own";
  comeBack.mockImplementation(
    async () =>
      await sleep(1, {
        account: "ana@pomar.example.com",
        info: { by: "Bia <b>", name: 'Ana "x"', role: "member" },
        name: "Ana Prado",
        proof: "sealed",
        secret: encodeURIComponent(secret),
        status: "join",
      } as const)
  );
  const [answer] = await answers(1, COMPANY_CALLBACK);
  const html = (await answer?.text()) ?? "";
  expect(answer?.status).toBe(200);
  // What they join as is there from the first page on.
  expect(html).toContain("Bia &lt;b&gt; invited you. You join as a Member");
  expect(html).not.toContain("The invite changed");
  expect(html).toContain("ana@pomar.example.com");
  // What whoever invited wrote, before what the provider says.
  expect(html).toContain('value="Ana &quot;x&quot;"');
  expect(html).toContain('action="./join"');
  expect(html).not.toContain(encodeURIComponent(secret));
  const [kept, gone] = (answer?.headers.getSetCookie() ?? []).toSorted();
  expect(kept).toMatch(
    /^popos-company-join=\S+; HttpOnly; SameSite=Strict; Path=\/; Max-Age=1800$/u
  );
  expect(gone).toMatch(/^popos-company=; .*Max-Age=0$/u);
});

test("shows an invite that changed before it counts, with what was typed", async () => {
  lookup = 0;
  join.mockImplementation(
    async () =>
      await sleep(1, {
        account: "ana@pomar.example.com",
        info: { about: "Vendas", by: "Caio", name: "Ana", role: "admin" },
        proof: "sealed again",
        status: "changed",
      } as const)
  );
  const [answer] = await answers(1, "/sign-in/company/join", {
    about: "Compras",
    name: "Ana Prado",
    proof: "sealed",
  });
  const html = (await answer?.text()) ?? "";
  expect(answer?.status).toBe(200);
  expect(html).toContain("Caio invited you");
  expect(html).toContain('role="alert">The invite changed');
  expect(html).toContain("You join as an Admin, and you see everything.");
  expect(html).toContain('name="proof" value="sealed again"');
  expect(html).toContain('value="Ana Prado"');
  expect(html).toContain('value="Compras"');
  // Nothing is wrong with the name, and this browser's half still serves.
  expect(html).not.toContain(`aria-invalid="true"`);
  expect(answer?.headers.getSetCookie()).toStrictEqual([]);
});

// What the page's form sends back besides what is typed.
const keptIn = (html: string): Record<string, string> =>
  Object.fromEntries(
    [
      ...html.matchAll(
        /<input type="hidden" name="(?<name>[a-z]+)" value="(?<value>[^"]*)">/gu
      ),
    ].map(({ groups }) => [groups?.name ?? "", groups?.value ?? ""])
  );
const answered = async (form: Record<string, string>): Promise<string> => {
  const [page] = await answers(1, "/sign-in/company/join", form);
  return (await page?.text()) ?? "";
};

test("keeps saying that the invite changed while the name is put right", async () => {
  lookup = 0;
  const error = "Type your name";
  const info = { by: "Caio", role: "admin" } as const;
  const role =
    "Caio invited you. You join as an Admin, and you see everything.";
  join.mockResolvedValue({ error, info, status: "again" });
  const plain = await answered({ name: "", proof: "sealed" });
  expect(plain).toContain(role);
  expect(plain).toContain(error);
  expect(plain).not.toContain("The invite changed");
  // Only what this page itself sends back says so.
  await expect(
    answered({ changed: "no", name: "", proof: "sealed" })
  ).resolves.toBe(plain);

  join.mockResolvedValueOnce({
    info,
    proof: "sealed again",
    status: "changed",
  });
  let html = await answered({ name: "Ana", proof: "sealed" });
  // However many times the name is wrong.
  for (let round = 0; round < 3; round += 1) {
    expect(html).toContain('role="alert">The invite changed');
    expect(html).toContain(role);
    expect(html.includes(error)).toBe(round > 0);
    const kept = keptIn(html);
    expect(kept.proof).toBe("sealed again");
    // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
    html = await answered({ ...kept, name: "" });
  }
});

test("takes who said yes too many times on to the provider's page, and holds nothing against them", async () => {
  lookup = 0;
  join.mockImplementation(
    async () => await sleep(1, { status: "enough" } as const)
  );
  // As with Enter held down: far more than the tries an address has.
  for (let round = 0; round < 3; round += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
    expect(waiting(await accept(15))).toBe(0);
  }
  expect(doors.blocked("join", "203.0.113.7")).toBeFalsy();
  const [page] = await answers(1, "/sign-in/company/join", {
    name: "Ana",
    proof: "sealed",
  });
  // Never a redirect: a browser stops a form that is sent on to another site, as
  // the provider's page is.
  expect(page?.status).toBe(200);
  const way = "../company?lang=en";
  expect(page?.headers.get("refresh")).toBe(`0; url=${way}`);
  expect(page?.headers.get("content-security-policy")).toContain(
    "form-action 'self';"
  );
  // The cookie of the page stays, for a yes that is still on its way.
  expect(page?.headers.getSetCookie()).toStrictEqual([]);
  const html = (await page?.text()) ?? "";
  expect(html).toContain(`href="${way}">Sign in with the company`);
  expect(html).toContain("Your account is ready");
});

test("writes what others typed as words, never as part of the page", async () => {
  lookup = 0;
  const mark = '<img src="x">';
  const safe = "&lt;img src=&quot;x&quot;&gt;";
  const said = {
    account: `account ${mark}`,
    info: { access: "picked", by: `by ${mark}`, role: "member" },
  } as const;
  join.mockResolvedValueOnce({
    ...said,
    proof: `proof ${mark}`,
    status: "changed",
  });
  join.mockResolvedValueOnce({
    ...said,
    error: `error ${mark}`,
    status: "again",
  });
  for (const what of ["proof", "error"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
    const html = await answered({
      about: `about ${mark}`,
      name: `name ${mark}`,
      proof: "sealed",
    });
    expect(html).toContain(`by ${safe} invited you.`);
    // What they join as names whoever invited them again.
    expect(html.split(`by ${safe}`)).toHaveLength(3);
    for (const where of [what, "account", "name", "about"]) {
      expect(html).toContain(`${where} ${safe}`);
    }
    expect(html).not.toContain("<img");
  }
});

test("sends whoever is already in to the app, without another key", async () => {
  lookup = 0;
  here = { device: "device", name: "Ana", personId: "ana" };
  const [answer] = await answers(1, "/sign-in/company/join", {
    name: "Ana",
    proof: "sealed",
  });
  expect(answer?.status).toBe(303);
  expect(answer?.headers.get("location")).toBe("../../");
  expect(answer?.headers.getSetCookie()).toStrictEqual([
    expect.stringMatching(/^popos-company-join=; .*Max-Age=0$/u),
  ]);
  expect(join).not.toHaveBeenCalled();
});

test("holds nothing against who came in, or was turned down for who they are", async () => {
  lookup = 0;
  join.mockImplementation(
    async () => await sleep(1, { key: "p_x", status: "in" } as const)
  );
  comeBack.mockImplementation(
    async () => await sleep(1, { status: "uninvited" } as const)
  );
  for (let round = 0; round < 2; round += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
    await expect(accept(15)).resolves.toStrictEqual(
      Array.from({ length: 15 }, () => 303)
    );
    // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
    await burst(15);
  }
  expect(waiting(await burst(1))).toBe(0);
});

test.each([
  ["/", "tucano"],
  ["/os/", "tucano-folder"],
])(
  "keeps the key of who came in for the folder %s alone",
  async (folder, name) => {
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
    expect(
      key?.startsWith(`${name}=key-3; HttpOnly; SameSite=Lax; `)
    ).toBeTruthy();
    expect(key).toContain(`; Path=${folder}; `);
  }
);

test.each([
  ["/", "tucano"],
  ["/os/", "tucano-folder"],
])(
  "keeps the key of who accepted an invite for the folder %s alone",
  async (folder, name) => {
    base = folder;
    lookup = 0;
    join.mockResolvedValue({ key: "key-4", status: "in" });
    const [answer] = await answers(1, "/sign-in/company/join", {
      name: "Ana",
      proof: "x",
    });
    expect(answer?.status).toBe(303);
    expect(answer?.headers.get("location")).toBe("../../");
    const [key] = answer?.headers.getSetCookie() ?? [];
    expect(key?.startsWith(`${name}=key-4; `)).toBeTruthy();
    expect(key).toContain(`; Path=${folder}; `);
  }
);
