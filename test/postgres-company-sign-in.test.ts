// Signing in with the company's account (docs/adr/0014), against a real
// PostgreSQL and an identity provider of the tests' own: who may connect it, who
// each account lets in and what ends that. Who comes in by an invite is
// test/postgres-company-invites.test.ts, how the provider is spoken with is
// test/oidc-provider.test.ts, and the pages are test/postgres-company-web.test.ts.
// They start PostgreSQL in Docker, so they run only with POSTGRES_PROOF=1.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";

import { OidcProviders } from "../src/core/oidc/provider";
import { PostgresAdministration } from "../src/core/postgres/administration";
import { PostgresCompanySignIn } from "../src/core/postgres/company-sign-in";
import type { CameBack, Left } from "../src/core/postgres/company-sign-in";
import { deviceIdOf } from "../src/core/postgres/devices";
import type { MyDevice } from "../src/core/postgres/my-email";
import { PostgresPeople } from "../src/core/postgres/people";
import { reconcile } from "../src/core/postgres/restore";
import { sealer } from "../src/core/postgres/sealing";
import { PostgresTeamHistory } from "../src/core/postgres/team-history";
import { remoteFetch } from "../src/core/remote-mcp/reach";
import { FakeOidc } from "./helpers/fake-oidc";
import {
  cleanProof,
  connection,
  defaultRevocations,
  discardRevocations,
  FIXTURE,
  loadProof,
  prepareProof,
  revocationsOf,
  startInstallation,
} from "./helpers/postgres-proof";
import type { ProofInstallation } from "./helpers/postgres-proof";

const PROOF = process.env.POSTGRES_PROOF === "1";
const MINUTE = 60_000;
const LATE = 60_000;
const CALLBACK = "https://popos.example.com/sign-in/company/callback";
const LABEL = "Chrome · macOS";

let alpha: ProofInstallation;
let pool: Pool;
let root = "";
let people: PostgresPeople;
let admin: PostgresAdministration;
let provider: FakeOidc;
let company: PostgresCompanySignIn;
let serverKey: Buffer;
let count = 0;

const open = (key = serverKey, installation = alpha): PostgresCompanySignIn => {
  const internal = [provider.issuer];
  return new PostgresCompanySignIn(pool, {
    callback: CALLBACK,
    people,
    providers: new OidcProviders({
      fetch: remoteFetch({ internal, maxBytes: 100_000 }),
      internal,
    }),
    sealer: sealer(key, installation.identity.id, "company sign-in v1"),
  });
};

const connect = async (over: Record<string, unknown> = {}): Promise<void> => {
  await company.connect(FIXTURE.owner, {
    clientId: provider.clientId,
    clientSecret: provider.clientSecret,
    issuer: provider.issuer,
    ...over,
  });
};

const deviceOf = (personId: string, key: string): MyDevice => {
  const device = deviceIdOf(key);
  if (device === undefined) {
    throw new Error("a key with no device");
  }
  return { device, personId };
};

// Someone new here, signed in on one device.
async function newcomer(role: "admin" | "member" = "member") {
  const { code } = await admin.createInvite(FIXTURE.owner, { role });
  count += 1;
  const joined = await people.join(code, `Pessoa Ficticia ${count}`);
  if ("error" in joined) {
    throw new Error(joined.error);
  }
  const { id } = joined.person;
  return { id, key: joined.key, me: deviceOf(id, joined.key) };
}

const gone = (left: Left): { url: string; visit: string } => {
  if (left.status !== "go") {
    throw new Error(`leaving answered ${left.status}`);
  }
  return left;
};

// What the provider sends the browser back with, as the account signed in there.
const visiting = async (url: string) => {
  const back = await FakeOidc.visit(url);
  const said = (name: string): string | null => back.searchParams.get(name);
  return {
    code: said("code"),
    error: said("error"),
    issuer: said("iss"),
    state: said("state"),
  };
};

const as = (sub: string): void => {
  provider.account = { email: `${sub}@example.com`, name: sub, sub };
};

// A whole way there and back without being signed in here.
async function signIn(sub: string, now?: number): Promise<CameBack> {
  as(sub);
  const { url, visit } = gone(await company.leave(undefined, now));
  const said = await visiting(url);
  return await company.back({ label: LABEL, me: undefined, said, visit }, now);
}

// As far as the page that asks whether this is the account.
async function shown(me: MyDevice, sub: string): Promise<string> {
  as(sub);
  const ticket = company.ticket(me);
  const { url, visit } = gone(await company.leave({ me, ticket }));
  const said = await visiting(url);
  const came = await company.back({ label: LABEL, me, said, visit });
  if (came.status !== "confirm") {
    throw new Error(`coming back answered ${came.status}`);
  }
  expect(came.account).toBe(`${sub}@example.com`);
  return came.proof;
}

const link = async (me: MyDevice, sub: string) =>
  await company.confirm(me, await shown(me, sub));

// Someone who linked the account they have at the company.
async function linked() {
  const person = await newcomer();
  const sub = `sub-${count}`;
  await expect(link(person.me, sub)).resolves.toStrictEqual({
    account: `${sub}@example.com`,
    status: "linked",
  });
  return { ...person, sub };
}

const keysOf = async (personId: string): Promise<number> => {
  const { rowCount } = await pool.query(
    "SELECT 1 FROM person_keys WHERE person_id = $1",
    [personId]
  );
  return rowCount ?? 0;
};

const accounts = async (): Promise<number> => {
  const { rowCount } = await pool.query("SELECT 1 FROM company_accounts");
  return rowCount ?? 0;
};

const refusal = async (work: Promise<unknown>): Promise<string> => {
  try {
    await work;
  } catch (error) {
    if (error instanceof Error) {
      return "code" in error && typeof error.code === "string"
        ? error.code
        : error.message;
    }
    throw error;
  }
  return "nothing";
};

describe.skipIf(!PROOF)("signing in with the company's account", () => {
  beforeAll(async () => {
    root = path.join(mkdtempSync(path.join(tmpdir(), "pg-company-")), "proof");
    mkdirSync(root);
    await prepareProof(root);
    const [installation] = loadProof(root);
    if (!installation) {
      throw new Error("no installation to test on");
    }
    alpha = installation;
    pool = await startInstallation(alpha);
    people = new PostgresPeople(pool);
    admin = new PostgresAdministration(pool);
    serverKey = randomBytes(32);
  }, 300_000);

  beforeEach(async () => {
    provider = await FakeOidc.start();
    company = open();
    await connect();
  });

  afterEach(async () => {
    await company.disconnect(FIXTURE.owner);
    await provider.stop();
  });

  afterAll(async () => {
    await pool.end();
    if (existsSync(path.join(root, "proof.json"))) {
      await cleanProof(root);
    }
    discardRevocations(defaultRevocations(root));
  }, 120_000);

  describe("the provider", () => {
    it(
      "is connected, changed, read and turned off by the owner alone",
      async () => {
        const [boss, member] = [await newcomer("admin"), await newcomer()];
        const { issuer } = provider;
        const tries = [boss, member].flatMap(({ id }) => [
          company.settings(id),
          company.disconnect(id),
          company.connect(id, { clientId: "x", issuer }),
        ]);
        await expect(Promise.all(tries.map(refusal))).resolves.toStrictEqual(
          tries.map(() => "owner-only")
        );
        await expect(company.offered()).resolves.toBeTruthy();
      },
      LATE
    );

    it(
      "shows the owner what was typed, and never the secret",
      async () => {
        const seen = await company.settings(FIXTURE.owner);
        expect(seen).toMatchObject({
          callback: CALLBACK,
          connected: {
            clientId: provider.clientId,
            hasSecret: true,
            issuer: provider.issuer,
            linked: 0,
          },
        });
        const { rows } = await pool.query<{ row: string }>(
          "SELECT company_sign_in::text AS row FROM company_sign_in"
        );
        for (const text of [JSON.stringify(seen), rows[0]?.row ?? ""]) {
          expect(text).toContain(provider.issuer);
          expect(text).not.toContain(provider.clientSecret);
        }
      },
      LATE
    );

    it(
      "keeps nothing of one that isn't a provider, or of a value that can't be one",
      async () => {
        await company.disconnect(FIXTURE.owner);
        const typed: Record<string, unknown>[] = [
          { issuer: "id.example.com" },
          { issuer: `${provider.issuer}/nowhere` },
          { issuer: 7 },
          { clientId: "" },
          { clientId: "two\nlines" },
          { clientId: undefined },
          { clientSecret: "a\u0000b" },
          { clientSecret: "x".repeat(2001) },
          { clientSecret: 7 },
        ];
        for (const over of typed) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(refusal(connect(over))).resolves.not.toBe("nothing");
        }
        await expect(company.offered()).resolves.toBeFalsy();
        await expect(company.leave(undefined)).resolves.toStrictEqual({
          status: "off",
        });
      },
      LATE
    );

    it(
      "undoes the links with another application at the same provider, and not with a new secret",
      async () => {
        const person = await linked();
        await connect({ clientSecret: "a new one" });
        await expect(company.mine(person.id)).resolves.toMatchObject({
          linked: { account: `${person.sub}@example.com` },
        });
        // Some providers know each person by another subject there.
        await connect({ clientId: "another" });
        await expect(accounts()).resolves.toBe(0);
        await expect(company.mine(person.id)).resolves.toStrictEqual({
          offered: true,
        });
      },
      LATE
    );

    it(
      "asks for no secret where there was none",
      async () => {
        await connect({ clientSecret: "" });
        await connect({ clientId: "another", clientSecret: undefined });
        await expect(company.settings(FIXTURE.owner)).resolves.toMatchObject({
          connected: { clientId: "another", hasSecret: false },
        });
      },
      LATE
    );

    it(
      "keeps the secret when none is typed, and only for the same provider and id",
      async () => {
        const person = await linked();
        await connect({ clientSecret: undefined });
        await expect(signIn(person.sub)).resolves.toMatchObject({
          status: "in",
        });
        const other = await FakeOidc.start();
        try {
          const asked = other.asked.length;
          const reach = open();
          company = new PostgresCompanySignIn(pool, {
            callback: CALLBACK,
            people,
            providers: new OidcProviders({
              fetch: remoteFetch({
                internal: [provider.issuer, other.issuer],
                maxBytes: 100_000,
              }),
              internal: [provider.issuer, other.issuer],
            }),
            sealer: sealer(serverKey, alpha.identity.id, "company sign-in v1"),
          });
          for (const over of [
            { clientId: "another", clientSecret: undefined },
            { clientSecret: undefined, issuer: other.issuer },
          ]) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
            await expect(refusal(connect(over))).resolves.toMatch(/Secret/u);
          }
          // It was asked who it is, and given nothing.
          expect(other.asked.slice(asked)).toStrictEqual([
            "GET /.well-known/openid-configuration",
          ]);
          await expect(accounts()).resolves.toBe(1);
          // Another provider's people are others: what was linked ends.
          await connect({ issuer: other.issuer });
          await expect(accounts()).resolves.toBe(0);
          company = reach;
        } finally {
          await other.stop();
        }
      },
      LATE
    );

    it(
      "works without a secret when the provider gives none",
      async () => {
        provider.clientSecret = undefined;
        await connect({ clientSecret: "" });
        await expect(company.settings(FIXTURE.owner)).resolves.toMatchObject({
          connected: { hasSecret: false },
        });
        await linked();
      },
      LATE
    );

    it(
      "says it needs setting up when the server's own key changed",
      async () => {
        const person = await linked();
        company = open(randomBytes(32));
        await expect(signIn(person.sub)).resolves.toStrictEqual({
          problem: "client",
          status: "failed",
        });
      },
      LATE
    );
  });

  describe("linking", () => {
    it(
      "lets the account in from then on, on a device of its own",
      async () => {
        const person = await linked();
        await expect(company.mine(person.id)).resolves.toMatchObject({
          linked: { account: `${person.sub}@example.com` },
          offered: true,
        });
        const came = await signIn(person.sub);
        if (came.status !== "in") {
          throw new Error(came.status);
        }
        await expect(people.authenticate(came.key)).resolves.toMatchObject({
          id: person.id,
        });
        await expect(keysOf(person.id)).resolves.toBe(2);
      },
      LATE
    );

    it(
      "never happens by itself, whatever email the provider says",
      async () => {
        const person = await newcomer();
        await pool.query(
          "INSERT INTO person_emails (person_id, email, confirmed_at) VALUES ($1, $2, 1)",
          [person.id, "chefe@example.com"]
        );
        await expect(signIn("chefe")).resolves.toStrictEqual({
          status: "stranger",
        });
        await expect(accounts()).resolves.toBe(0);
        await expect(keysOf(person.id)).resolves.toBe(1);
      },
      LATE
    );

    it(
      "takes the ticket and the yes only from the device that started, in time",
      async () => {
        const [one, two] = [await newcomer(), await newcomer()];
        const second = deviceOf(one.id, two.key);
        const ticket = company.ticket(one.me);
        const late = Date.now() + 3 * MINUTE;
        for (const [me, at] of [
          [two.me, undefined],
          [second, undefined],
          [one.me, late],
        ] as const) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(
            company.leave({ me, ticket }, at)
          ).resolves.toStrictEqual({ status: "stale" });
        }
        const proof = await shown(one.me, "sub-one");
        for (const [me, at] of [
          [two.me, undefined],
          [second, undefined],
          [one.me, Date.now() + 11 * MINUTE],
        ] as const) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(company.confirm(me, proof, at)).resolves.toStrictEqual({
            status: "stale",
          });
        }
        await expect(accounts()).resolves.toBe(0);
      },
      LATE
    );

    it(
      "stops when someone else is signed in on the way back",
      async () => {
        const [one, two] = [await newcomer(), await newcomer()];
        as("sub-elsewhere");
        const ticket = company.ticket(one.me);
        const { url, visit } = gone(
          await company.leave({ me: one.me, ticket })
        );
        const said = await visiting(url);
        const second = deviceOf(one.id, two.key);
        for (const me of [two.me, second, undefined]) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(
            company.back({ label: LABEL, me, said, visit })
          ).resolves.toStrictEqual({ status: "elsewhere" });
        }
        // The code was never traded: it still serves whoever started.
        await expect(
          company.back({ label: LABEL, me: one.me, said, visit })
        ).resolves.toMatchObject({ status: "confirm" });
      },
      LATE
    );

    it(
      "gives an account to one person, and a person one account",
      async () => {
        const person = await linked();
        const other = await newcomer();
        await expect(link(other.me, person.sub)).resolves.toStrictEqual({
          status: "taken",
        });
        await expect(link(person.me, "sub-new")).resolves.toMatchObject({
          status: "linked",
        });
        await expect(signIn(person.sub)).resolves.toStrictEqual({
          status: "stranger",
        });
        await expect(link(other.me, person.sub)).resolves.toMatchObject({
          status: "linked",
        });
        const both = await Promise.all([
          shown(person.me, "sub-race"),
          shown(other.me, "sub-race"),
        ]).then(
          async ([mine, theirs]) =>
            await Promise.all([
              company.confirm(person.me, mine),
              company.confirm(other.me, theirs),
            ])
        );
        expect(both.map(({ status }) => status).toSorted()).toStrictEqual([
          "linked",
          "taken",
        ]);
      },
      LATE
    );

    it(
      "ends with the person's own hand, and says so in the history",
      async () => {
        const person = await linked();
        await company.unlink(person.id, Date.now() + 1);
        await company.unlink(person.id, Date.now() + 2);
        await expect(company.mine(person.id)).resolves.toStrictEqual({
          offered: true,
        });
        await expect(signIn(person.sub)).resolves.toStrictEqual({
          status: "stranger",
        });
        const { rows } = await pool.query<{ kind: string }>(
          "SELECT kind FROM activity WHERE target = $1 AND kind LIKE 'person.company%' ORDER BY at, id",
          [person.id]
        );
        expect(rows.map(({ kind }) => kind)).toStrictEqual([
          "person.company_linked",
          "person.company_unlinked",
        ]);
      },
      LATE
    );
  });

  describe("coming back", () => {
    it(
      "asks the provider nothing for a visit this browser didn't start",
      async () => {
        const person = await linked();
        as(person.sub);
        const { url, visit } = gone(await company.leave(undefined));
        const said = await visiting(url);
        const { visit: another } = gone(await company.leave(undefined));
        const before = provider.asked.length;
        const tries = [
          { said, visit: undefined },
          { said, visit: "v1.AAAA" },
          { said, visit: another },
          { said, visit: `${visit.slice(0, -4)}AAAA` },
          { said: { ...said, state: "made-up" }, visit },
          { said: { ...said, state: null }, visit },
        ];
        for (const o of tries) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(
            company.back({ label: LABEL, me: undefined, ...o })
          ).resolves.toStrictEqual({ status: "stale" });
        }
        await expect(
          company.back(
            { label: LABEL, me: undefined, said, visit },
            Date.now() + 11 * MINUTE
          )
        ).resolves.toStrictEqual({ status: "stale" });
        expect(provider.asked).toHaveLength(before);
        await expect(
          company.back({ label: LABEL, me: undefined, said, visit })
        ).resolves.toMatchObject({ status: "in" });
        // What came back once opens nothing again.
        await expect(
          company.back({ label: LABEL, me: undefined, said, visit })
        ).resolves.toStrictEqual({ problem: "refused", status: "failed" });
        await expect(keysOf(person.id)).resolves.toBe(2);
      },
      LATE
    );

    it(
      "takes the provider's no",
      async () => {
        const { url, visit } = gone(await company.leave(undefined));
        const { state } = await visiting(url);
        const said = {
          code: null,
          error: "access_denied",
          issuer: null,
          state,
        };
        await expect(
          company.back({ label: LABEL, me: undefined, said, visit })
        ).resolves.toStrictEqual({ status: "denied" });
      },
      LATE
    );

    it.each([
      ["unauthorized_client", "client"],
      ["invalid_scope", "client"],
      ["temporarily_unavailable", "unreachable"],
    ])(
      "tells a provider's %s from a no",
      async (error, problem) => {
        const { url, visit } = gone(await company.leave(undefined));
        const { state } = await visiting(url);
        const said = { code: null, error, issuer: null, state };
        await expect(
          company.back({ label: LABEL, me: undefined, said, visit })
        ).resolves.toStrictEqual({ problem, status: "failed" });
      },
      LATE
    );

    it(
      "opens nothing once the provider was turned off or changed meanwhile",
      async () => {
        const person = await linked();
        as(person.sub);
        const { url, visit } = gone(await company.leave(undefined));
        const said = await visiting(url);
        const proof = await shown(person.me, "sub-late");
        const nothing = async (): Promise<void> => {
          const before = provider.asked.length;
          await expect(
            company.back({ label: LABEL, me: undefined, said, visit })
          ).resolves.toStrictEqual({ status: "stale" });
          await expect(
            company.confirm(person.me, proof)
          ).resolves.toStrictEqual({ status: "stale" });
          expect(provider.asked).toHaveLength(before);
        };
        await connect({ clientId: "another" });
        await nothing();
        await company.disconnect(FIXTURE.owner);
        await nothing();
        await connect();
        await expect(signIn(person.sub)).resolves.toStrictEqual({
          status: "stranger",
        });
      },
      LATE
    );
  });

  describe("access that ended", () => {
    it(
      "says the same to an account unknown, suspended or removed",
      async () => {
        const [suspended, removed] = [await linked(), await linked()];
        await admin.suspendPerson(FIXTURE.owner, suspended.id);
        await admin.removePerson(FIXTURE.owner, removed.id);
        for (const sub of [suspended.sub, removed.sub, "sub-nobody"]) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(signIn(sub)).resolves.toStrictEqual({
            status: "stranger",
          });
        }
        await expect(keysOf(suspended.id)).resolves.toBe(0);
        // The key a removed person had stays, for its page to say so. No new one.
        await expect(keysOf(removed.id)).resolves.toBe(1);
        // Removing someone gives the account back; suspending keeps it theirs.
        await expect(accounts()).resolves.toBe(1);
      },
      LATE
    );

    it(
      "opens again after reactivating, but not with a visit from before",
      async () => {
        const person = await linked();
        as(person.sub);
        const { url, visit } = gone(await company.leave(undefined));
        const said = await visiting(url);
        await admin.suspendPerson(FIXTURE.owner, person.id);
        await admin.reactivatePerson(FIXTURE.owner, person.id);
        await expect(
          company.back({ label: LABEL, me: undefined, said, visit })
        ).resolves.toStrictEqual({ status: "stranger" });
        await expect(signIn(person.sub)).resolves.toMatchObject({
          status: "in",
        });
      },
      LATE
    );

    it(
      "leaves no key behind when the person is suspended at the same moment",
      async () => {
        for (let round = 0; round < 5; round += 1) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const person = await linked();
          as(person.sub);
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const { url, visit } = gone(await company.leave(undefined));
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const said = await visiting(url);
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await Promise.all([
            company.back({ label: LABEL, me: undefined, said, visit }),
            admin.suspendPerson(FIXTURE.owner, person.id),
          ]);
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(keysOf(person.id)).resolves.toBe(0);
        }
      },
      LATE
    );

    it(
      "keeps nobody's account after a restore",
      async () => {
        const person = await linked();
        const sql = new Pool(connection(alpha, "admin"));
        try {
          await reconcile(
            sql,
            revocationsOf(alpha, defaultRevocations(root)),
            Date.now()
          );
        } finally {
          await sql.end();
        }
        await expect(company.offered()).resolves.toBeFalsy();
        await expect(accounts()).resolves.toBe(0);
        await connect();
        await expect(signIn(person.sub)).resolves.toStrictEqual({
          status: "stranger",
        });
      },
      LATE
    );
  });

  it(
    "tells the team's history who connected and turned it off, without the id or the secret",
    async () => {
      await company.disconnect(FIXTURE.owner, Date.now() + 1);
      const { rows } = await pool.query<{ detail: unknown; kind: string }>(
        "SELECT kind, detail::jsonb AS detail FROM activity WHERE target = 'company' ORDER BY at DESC, id DESC LIMIT 2"
      );
      expect(rows.toReversed()).toStrictEqual([
        { detail: { issuer: provider.issuer }, kind: "company.connected" },
        { detail: null, kind: "company.disconnected" },
      ]);
      const page = await new PostgresTeamHistory(pool).activity(FIXTURE.owner);
      const written = JSON.stringify(page);
      expect(written).toContain("company.disconnected");
      expect(written).toContain(provider.issuer);
      expect(written).not.toContain(provider.clientId);
    },
    LATE
  );
});
