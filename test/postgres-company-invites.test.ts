// Accepting an invite with the company's account (docs/adr/0014), against a real
// PostgreSQL and an identity provider of the tests' own: whom each invite lets
// in, what they come in with and what stops them. The pages are
// test/postgres-company-web.test.ts, and who is already here is
// test/postgres-company-sign-in.test.ts. They start PostgreSQL in Docker, so
// they run only with POSTGRES_PROOF=1.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Pool } from "pg";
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
import {
  PostgresAdministration,
  shareAdministration,
} from "../src/core/postgres/administration";
import { PostgresCompanySignIn } from "../src/core/postgres/company-sign-in";
import type {
  CameBack,
  Joined,
  Welcomed,
} from "../src/core/postgres/company-sign-in";
import { deviceIdOf } from "../src/core/postgres/devices";
import { PostgresPeople } from "../src/core/postgres/people";
import { sealer } from "../src/core/postgres/sealing";
import type { Sealer } from "../src/core/postgres/sealing";
import { PostgresTeams } from "../src/core/postgres/teams";
import { remoteFetch } from "../src/core/remote-mcp/reach";
import { FakeOidc } from "./helpers/fake-oidc";
import type { FakeAccount } from "./helpers/fake-oidc";
import { waitFor } from "./helpers/postgres-page";
import {
  cleanProof,
  defaultRevocations,
  discardRevocations,
  FIXTURE,
  loadProof,
  prepareProof,
  startInstallation,
} from "./helpers/postgres-proof";

const PROOF = process.env.POSTGRES_PROOF === "1";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const LATE = 60_000;
// How long the same yes still opens after it brought someone in.
const AGAIN = 10_000;
// The keys someone may have from then on before it no longer does.
const KEYS = 5;
const LABEL = "Chrome · macOS";
const STRANGER = { status: "stranger" };
const UNINVITED = { status: "uninvited" };
const GONE = { status: "gone" };

let pool: Pool;
let root = "";
let people: PostgresPeople;
let admin: PostgresAdministration;
let provider: FakeOidc;
let company: PostgresCompanySignIn;
let seals: Sealer;
let count = 0;

const connect = async (clientId = provider.clientId): Promise<void> => {
  await company.connect(FIXTURE.owner, {
    clientId,
    clientSecret: provider.clientSecret,
    issuer: provider.issuer,
  });
};

// Someone nobody here knows, signed in at the provider from now on.
const someone = (over: Partial<FakeAccount> = {}) => {
  count += 1;
  const n = String(count);
  const account = {
    email: `pessoa${n}@pomar.example.com`,
    name: `Pessoa Ficticia ${n}`,
    sub: `sub-${n}`,
    ...over,
  };
  provider.account = account;
  return account;
};

const inviteFor = async (
  email?: string,
  more: {
    name?: string;
    now?: number;
    role?: "admin" | "member";
    teams?: string[];
  } = {}
) => {
  const { now, ...rest } = more;
  return await admin.createInvite(
    FIXTURE.owner,
    { role: "member", ...rest, ...(email === undefined ? {} : { email }) },
    now
  );
};

const codeFor = async (email?: string): Promise<string> => {
  const { code } = await inviteFor(email);
  return code;
};

// To the provider and back, as whoever is signed in there. `between`: what
// happens here while they are there.
async function come(
  invite?: string,
  o: { between?: () => Promise<unknown>; now?: number } = {}
): Promise<CameBack> {
  const left = await company.leave(
    invite === undefined ? undefined : { invite },
    o.now
  );
  if (left.status !== "go") {
    throw new Error(`leaving answered ${left.status}`);
  }
  const { searchParams } = await FakeOidc.visit(left.url);
  await o.between?.();
  const said = {
    code: searchParams.get("code"),
    error: searchParams.get("error"),
    issuer: searchParams.get("iss"),
    state: searchParams.get("state"),
  };
  const { visit } = left;
  return await company.back(
    { label: LABEL, me: undefined, said, visit },
    o.now
  );
}

// As far as the page that asks for their name.
async function welcomed(invite?: string, now?: number): Promise<Welcomed> {
  const came = await come(invite, now === undefined ? {} : { now });
  if (came.status !== "join") {
    throw new Error(`coming back answered ${came.status}`);
  }
  return came;
}

const join = async (
  { proof, secret }: { proof: unknown; secret: string | undefined },
  name: string,
  now?: number
): Promise<Joined> =>
  await company.join({ label: LABEL, lang: "en", name, proof, secret }, now);

const personOf = async (done: CameBack | Joined): Promise<string> => {
  if (done.status !== "in") {
    throw new Error(`joining answered ${done.status}`);
  }
  const person = await people.authenticate(done.key);
  if (!person) {
    throw new Error("the key opens nobody's account");
  }
  return person.id;
};

// Someone new, all the way in.
async function comeIn(invite: string, account = someone()): Promise<string> {
  provider.account = account;
  return await personOf(await join(await welcomed(invite), account.name));
}

const rowsOf = async (
  sql: string,
  ...values: unknown[]
): Promise<unknown[]> => {
  const { rows } = await pool.query<Record<string, unknown>>(sql, values);
  return rows;
};

// Everything an invite accepted would have written.
const written = async (): Promise<unknown[]> =>
  await rowsOf(
    `SELECT (SELECT count(*) FROM people)::int AS people,
      (SELECT count(*) FROM person_keys)::int AS keys,
      (SELECT count(*) FROM person_emails)::int AS emails,
      (SELECT count(*) FROM company_accounts)::int AS accounts,
      (SELECT count(*) FROM invites WHERE used_at IS NOT NULL)::int AS used`
  );

const isOpen = async (id: string): Promise<boolean> => {
  const found = await rowsOf(
    "SELECT 1 FROM invites WHERE hash = $1 AND used_at IS NULL AND revoked_at IS NULL",
    id
  );
  return found.length === 1;
};

const roleOf = async (personId: string): Promise<unknown[]> =>
  await rowsOf("SELECT role FROM people WHERE id = $1", personId);

const emailOf = async (personId: string): Promise<unknown[]> =>
  await rowsOf(
    "SELECT email FROM person_emails WHERE person_id = $1",
    personId
  );

const keysOf = async (person: string): Promise<unknown[]> =>
  await rowsOf(
    "SELECT count(*)::int AS keys FROM person_keys WHERE person_id = $1",
    person
  );

describe.skipIf(!PROOF)("an invite and the company's account", () => {
  beforeAll(async () => {
    root = path.join(
      mkdtempSync(path.join(tmpdir(), "pg-company-in-")),
      "proof"
    );
    mkdirSync(root);
    await prepareProof(root);
    const [alpha] = loadProof(root);
    if (!alpha) {
      throw new Error("no installation to test on");
    }
    pool = await startInstallation(alpha);
    people = new PostgresPeople(pool);
    admin = new PostgresAdministration(pool);
    provider = await FakeOidc.start();
    seals = sealer(randomBytes(32), alpha.identity.id, "company sign-in v1");
    const internal = [provider.issuer];
    company = new PostgresCompanySignIn(pool, {
      callback: "https://popos.example.com/sign-in/company/callback",
      people,
      providers: new OidcProviders({
        fetch: remoteFetch({ internal, maxBytes: 100_000 }),
        internal,
      }),
      sealer: seals,
    });
  }, 300_000);

  beforeEach(async () => {
    await connect();
  });

  afterEach(async () => {
    await company.disconnect(FIXTURE.owner);
  });

  afterAll(async () => {
    await provider?.stop();
    await pool?.end();
    if (existsSync(path.join(root, "proof.json"))) {
      await cleanProof(root);
    }
    discardRevocations(defaultRevocations(root));
  }, 120_000);

  describe("coming in", () => {
    it(
      "makes the person with their account linked, in the invite's teams",
      async () => {
        const { team } = await new PostgresTeams(pool).createTeam(
          FIXTURE.owner,
          { name: "Vendas" }
        );
        const account = someone();
        const older = await inviteFor(account.email);
        const { code, id } = await inviteFor(account.email, {
          teams: [team.id],
        });
        const person = await comeIn(code, account);

        await expect(
          rowsOf(
            "SELECT issuer, subject, account FROM company_accounts WHERE person_id = $1",
            person
          )
        ).resolves.toStrictEqual([
          {
            account: account.email,
            issuer: provider.issuer,
            subject: account.sub,
          },
        ]);
        await expect(
          rowsOf("SELECT team_id FROM team_people WHERE person_id = $1", person)
        ).resolves.toStrictEqual([{ team_id: team.id }]);
        await expect(emailOf(person)).resolves.toStrictEqual([
          { email: account.email },
        ]);
        // Nothing else made for that address waits for anyone.
        await expect(
          Promise.all([isOpen(id), isOpen(older.id)])
        ).resolves.toStrictEqual([false, false]);
        const told = await rowsOf(
          "SELECT kind FROM activity WHERE target = $1 ORDER BY kind",
          person
        );
        expect(told).toStrictEqual(
          expect.arrayContaining([
            { kind: "person.company_linked" },
            { kind: "person.joined" },
          ])
        );
        // From now on it is their way in, without the invite.
        await expect(personOf(await come())).resolves.toBe(person);
      },
      LATE
    );

    it(
      "writes nothing until they say their name",
      async () => {
        const account = someone();
        const { code, id } = await inviteFor(account.email, {
          name: "Bia do Pomar",
        });
        const before = await written();
        const page = await welcomed(code);
        expect(page).toMatchObject({
          account: account.email,
          info: { name: "Bia do Pomar", role: "member" },
          name: account.name,
        });
        await expect(written()).resolves.toStrictEqual(before);
        await expect(isOpen(id)).resolves.toBeTruthy();
      },
      LATE
    );

    it(
      "works from the sign-in page, for the email the invite was made for",
      async () => {
        const account = someone();
        await inviteFor(account.email);
        const person = await personOf(
          await join(await welcomed(), account.name)
        );
        await expect(emailOf(person)).resolves.toStrictEqual([
          { email: account.email },
        ]);
      },
      LATE
    );

    it(
      "says what is wrong with the name, and takes another",
      async () => {
        const taken = someone();
        const first = await inviteFor();
        await comeIn(first.code, taken);
        const account = someone();
        const { code } = await inviteFor(account.email);
        const page = await welcomed(code);
        const before = await written();
        for (const name of ["", "  ", taken.name, "x".repeat(61)]) {
          const again = join(page, name);
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(again).resolves.toMatchObject({
            account: account.email,
            info: { role: "member" },
            status: "again",
          });
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(again).resolves.toHaveProperty(
            "error",
            expect.stringMatching(/\w/u)
          );
        }
        await expect(written()).resolves.toStrictEqual(before);
        await expect(join(page, account.name)).resolves.toMatchObject({
          status: "in",
        });
      },
      LATE
    );
  });

  describe("whom an invite is for", () => {
    it(
      "is only the account whose email the provider says it checked",
      async () => {
        const { email } = someone();
        const { code, id } = await inviteFor(email);
        const before = await written();
        const others: Partial<FakeAccount>[] = [
          {},
          { email: "outra@pomar.example.com" },
          { email, email_verified: false },
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as some providers answer
          { email, email_verified: "true" as unknown as boolean },
          // A Cyrillic letter that looks like the first one.
          { email: email.replace("p", "р") },
        ];
        for (const other of others) {
          const { email: said, ...account } = someone(other);
          provider.account =
            other.email === undefined ? account : { ...account, email: said };
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(come(code)).resolves.toStrictEqual(UNINVITED);
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(come()).resolves.toStrictEqual(STRANGER);
        }
        await expect(written()).resolves.toStrictEqual(before);
        await expect(isOpen(id)).resolves.toBeTruthy();
        // Written in another case, it is the same address.
        someone({ email: email.toUpperCase() });
        await expect(welcomed(code)).resolves.toMatchObject({
          status: "join",
        });
      },
      LATE
    );

    it(
      "is whoever has its link when it names no email, and only them",
      async () => {
        const { code } = await inviteFor();
        const account = someone({ email_verified: false });
        await expect(come()).resolves.toStrictEqual(STRANGER);
        const person = await comeIn(code, account);
        // Where nobody wrote an address, the provider's word gives them none.
        await expect(emailOf(person)).resolves.toStrictEqual([]);
        const other = await comeIn(await codeFor());
        await expect(emailOf(other)).resolves.toStrictEqual([]);
      },
      LATE
    );

    it(
      "isn't someone with an email that became another person's",
      async () => {
        const account = someone();
        const { code } = await inviteFor(account.email);
        const page = await welcomed(code);
        const holder = await comeIn(await codeFor());
        provider.account = account;
        await pool.query(
          "INSERT INTO person_emails (person_id, email, confirmed_at) VALUES ($1, $2, 1)",
          [holder, account.email]
        );
        await expect(come(code)).resolves.toStrictEqual(UNINVITED);
        await expect(come()).resolves.toStrictEqual(STRANGER);
        await expect(join(page, account.name)).resolves.toStrictEqual(
          UNINVITED
        );
        // Nor by an invite that names no email, where the provider says so.
        const open = await codeFor();
        await expect(come(open)).resolves.toStrictEqual(UNINVITED);
        provider.account = { ...account, email_verified: false };
        await expect(welcomed(open)).resolves.toMatchObject({
          status: "join",
        });
      },
      LATE
    );

    it(
      "never brings back who was suspended, and does who was removed",
      async () => {
        const account = someone();
        const person = await comeIn(await codeFor(account.email), account);
        const { code, id } = await inviteFor();
        await admin.suspendPerson(FIXTURE.owner, person);
        const before = await written();
        await expect(come(code)).resolves.toStrictEqual(UNINVITED);
        await expect(come("made-up")).resolves.toStrictEqual(GONE);
        await expect(come()).resolves.toStrictEqual(STRANGER);
        // With another account of the same email there, neither.
        provider.account = { ...account, sub: `${account.sub}-other` };
        await expect(come(code)).resolves.toStrictEqual(UNINVITED);
        await expect(come()).resolves.toStrictEqual(STRANGER);
        await expect(written()).resolves.toStrictEqual(before);

        provider.account = account;
        // Reactivated while they were at the provider: that visit is too old.
        await expect(
          come(code, {
            between: async () => {
              await admin.reactivatePerson(FIXTURE.owner, person);
            },
          })
        ).resolves.toStrictEqual(UNINVITED);
        await expect(isOpen(id)).resolves.toBeTruthy();

        await admin.removePerson(FIXTURE.owner, person);
        // The name they had stays with what they left here.
        const page = await welcomed(code);
        const back = await personOf(
          await join(page, `${account.name} de novo`)
        );
        expect(back).not.toBe(person);
      },
      LATE
    );

    it(
      "isn't someone already here, who just comes in",
      async () => {
        const account = someone();
        const person = await comeIn(await codeFor(), account);
        const { code, id } = await inviteFor();
        await expect(personOf(await come(code))).resolves.toBe(person);
        await expect(isOpen(id)).resolves.toBeTruthy();
      },
      LATE
    );
  });

  describe("an invite that ended", () => {
    it(
      "lets no one in, whoever they are",
      async () => {
        const account = someone();
        const used = await inviteFor();
        await comeIn(used.code);
        const revoked = await inviteFor(account.email);
        await admin.revokeInvite(FIXTURE.owner, revoked.id);
        const old = await inviteFor(account.email, {
          now: Date.now() - 8 * DAY,
        });
        provider.account = account;
        const before = await written();
        for (const code of [
          used.code,
          revoked.code,
          old.code,
          "made-up",
          "",
          "x".repeat(5000),
        ]) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(come(code)).resolves.toStrictEqual(GONE);
        }
        await expect(come()).resolves.toStrictEqual(STRANGER);
        await expect(written()).resolves.toStrictEqual(before);
      },
      LATE
    );

    it(
      "stops who was at the provider, and who was typing their name",
      async () => {
        const account = someone();
        const first = await inviteFor(account.email);
        await expect(
          come(first.code, {
            between: async () => {
              await admin.revokeInvite(FIXTURE.owner, first.id);
            },
          })
        ).resolves.toStrictEqual(GONE);
        const second = await inviteFor(account.email);
        const page = await welcomed(second.code);
        const before = await written();
        await admin.revokeInvite(FIXTURE.owner, second.id);
        await expect(join(page, account.name)).resolves.toStrictEqual(GONE);
        // The day it expires, between the page and the name.
        const start = Date.now();
        const third = await inviteFor(account.email, {
          now: start - 7 * DAY + 5 * MINUTE,
        });
        const last = await welcomed(third.code, start);
        await expect(
          join(last, account.name, start + 6 * MINUTE)
        ).resolves.toStrictEqual(GONE);
        await expect(written()).resolves.toStrictEqual(before);
      },
      LATE
    );

    it(
      "and a provider that changed, too",
      async () => {
        const account = someone();
        const { code } = await inviteFor(account.email);
        const page = await welcomed(code);
        const before = await written();
        await connect("another-app");
        await expect(join(page, account.name)).resolves.toStrictEqual({
          status: "stale",
        });
        await company.disconnect(FIXTURE.owner);
        await expect(join(page, account.name)).resolves.toStrictEqual({
          status: "stale",
        });
        await expect(written()).resolves.toStrictEqual(before);
      },
      LATE
    );
  });

  describe("the invite its page showed", () => {
    it(
      "is the only one accepted: another one is shown first",
      async () => {
        const account = someone();
        const old = await inviteFor(account.email, {
          name: "Bia do Pomar",
          now: Date.now() - MINUTE,
        });
        const page = await welcomed();
        expect(page.info).toMatchObject({ name: "Bia do Pomar" });
        const newer = await inviteFor(account.email, {
          name: "Bia Prado",
          role: "admin",
        });
        const before = await written();
        // However many times they say yes, and before anything about the name.
        const said = await Promise.all([
          join(page, account.name),
          join(page, account.name),
          join(page, ""),
        ]);
        for (const answer of said) {
          expect(answer).toMatchObject({
            account: account.email,
            info: { name: "Bia Prado", role: "admin" },
            status: "changed",
          });
        }
        await expect(written()).resolves.toStrictEqual(before);
        await expect(
          Promise.all([isOpen(old.id), isOpen(newer.id)])
        ).resolves.toStrictEqual([true, true]);

        const [shown] = said;
        if (shown.status !== "changed") {
          throw new Error(shown.status);
        }
        const { proof } = shown;
        // Good only with this browser's half, as the first one.
        await expect(
          join({ proof, secret: "another" }, account.name)
        ).resolves.toStrictEqual({ status: "stale" });
        const person = await personOf(
          await join({ proof, secret: page.secret }, account.name)
        );
        await expect(roleOf(person)).resolves.toStrictEqual([
          { role: "admin" },
        ]);
      },
      LATE
    );

    it(
      "gives way to an older one when it is taken back, and to none",
      async () => {
        const account = someone();
        const old = await inviteFor(account.email, {
          name: "Caio Reis",
          now: Date.now() - MINUTE,
        });
        const newer = await inviteFor(account.email, { role: "admin" });
        const page = await welcomed();
        await admin.revokeInvite(FIXTURE.owner, newer.id);
        const before = await written();
        const answer = await join(page, account.name);
        expect(answer).toMatchObject({
          info: { name: "Caio Reis", role: "member" },
          status: "changed",
        });
        await admin.revokeInvite(FIXTURE.owner, old.id);
        await expect(join(page, account.name)).resolves.toStrictEqual(
          UNINVITED
        );
        await expect(written()).resolves.toStrictEqual(before);
      },
      LATE
    );

    it(
      "is the link's, whatever else was made for that email since",
      async () => {
        const account = someone();
        const { code } = await inviteFor(account.email);
        const page = await welcomed(code);
        await inviteFor(account.email, { role: "admin" });
        const person = await personOf(await join(page, account.name));
        await expect(roleOf(person)).resolves.toStrictEqual([
          { role: "member" },
        ]);
      },
      LATE
    );

    it(
      "gives no more time than the first page had",
      async () => {
        const start = Date.now();
        const account = someone();
        await inviteFor(account.email, { now: start - MINUTE });
        const page = await welcomed(undefined, start);
        await inviteFor(account.email, { now: start });
        const at = start + 29 * MINUTE;
        const answer = await join(page, account.name, at);
        if (answer.status !== "changed") {
          throw new Error(answer.status);
        }
        const { proof } = answer;
        const { secret } = page;
        await expect(
          join({ proof, secret }, account.name, start + 30 * MINUTE)
        ).resolves.toStrictEqual({ status: "stale" });
        await expect(
          join({ proof, secret }, account.name, at)
        ).resolves.toMatchObject({ status: "in" });
      },
      LATE
    );

    it(
      "has to be on the page: one from an earlier version starts again",
      async () => {
        const account = someone();
        await inviteFor(account.email);
        const before = await written();
        const secret = "half-of-the-proof";
        const what = {
          at: Date.now(),
          clientId: provider.clientId,
          email: account.email,
          issuer: provider.issuer,
          subject: account.sub,
        };
        const proof = seals.seal(
          ["join", secret],
          JSON.stringify({ until: Date.now() + MINUTE, what })
        );
        await expect(
          join({ proof, secret }, account.name)
        ).resolves.toStrictEqual({ status: "stale" });
        await expect(written()).resolves.toStrictEqual(before);
      },
      LATE
    );
  });

  describe("the page that asks for the name", () => {
    it(
      "opens again for a second click, and for nothing later",
      async () => {
        const start = Date.now();
        const account = someone();
        const { code } = await inviteFor(account.email);
        const page = await welcomed(code, start);
        // Open in another tab since then, with its own half of the proof.
        const other = await welcomed(code, start);
        const at = start + MINUTE;
        const person = await personOf(await join(page, account.name, at));
        for (const again of [page, other]) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const second = await join(again, account.name, at + AGAIN - 1);
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(personOf(second)).resolves.toBe(person);
        }
        const before = await written();
        for (const later of [at + AGAIN, start + 29 * MINUTE]) {
          for (const again of [page, other]) {
            // Not as a page that proves nothing: this one is someone's who is in.
            // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
            await expect(
              join(again, account.name, later)
            ).resolves.toStrictEqual({ status: "enough" });
          }
        }
        await expect(written()).resolves.toStrictEqual(before);
        // Their account still opens it, from the start.
        await expect(personOf(await come(code))).resolves.toBe(person);
      },
      LATE
    );

    it(
      "opens nothing for a second click with the clock set back ten seconds or more",
      async () => {
        const start = Date.now();
        const account = someone();
        const { code } = await inviteFor(account.email);
        const page = await welcomed(code, start);
        const at = start + 20 * MINUTE;
        const person = await personOf(await join(page, account.name, at));
        // As far before that yes as it would open after it, and no further.
        const second = await join(page, account.name, at - AGAIN + 1);
        await expect(personOf(second)).resolves.toBe(person);
        const before = await written();
        for (const now of [at - AGAIN, at - MINUTE, at - 19 * MINUTE]) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(join(page, account.name, now)).resolves.toStrictEqual({
            status: "enough",
          });
        }
        await expect(written()).resolves.toStrictEqual(before);
      },
      LATE
    );

    it(
      "opens for a few second clicks and no more",
      async () => {
        const start = Date.now();
        const account = someone();
        const { code } = await inviteFor(account.email);
        const pages = [
          await welcomed(code, start),
          await welcomed(code, start),
        ];
        const at = start + MINUTE;
        const [first] = pages;
        if (!first) {
          throw new Error("no page to say yes on");
        }
        const person = await personOf(await join(first, account.name, at));
        // From both tabs, with the clock set a little back meanwhile.
        const done = await Promise.all(
          Array.from({ length: 10 }, () => pages)
            .flat()
            .map(async (page) => await join(page, account.name, at - 1000))
        );
        const ended = (how: string): number =>
          done.filter(({ status }) => status === how).length;
        // Not as a page that came too late: these have just come in.
        expect({ enough: ended("enough"), in: ended("in") }).toStrictEqual({
          enough: 20 - (KEYS - 1),
          in: KEYS - 1,
        });
        await expect(keysOf(person)).resolves.toStrictEqual([{ keys: KEYS }]);
        for (const now of [at + 1, at + AGAIN]) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(join(first, account.name, now)).resolves.toStrictEqual({
            status: "enough",
          });
        }
        // The provider's page is still their way in.
        await expect(personOf(await come(code))).resolves.toBe(person);
        await expect(keysOf(person)).resolves.toStrictEqual([
          { keys: KEYS + 1 },
        ]);
      },
      LATE
    );

    it(
      "serves only the browser that came back, for half an hour",
      async () => {
        const account = someone();
        const { code } = await inviteFor(account.email);
        const [mine, other] = [await welcomed(code), await welcomed(code)];
        const before = await written();
        for (const [o, at] of [
          [{ proof: mine.proof, secret: other.secret }, undefined],
          [{ proof: mine.proof, secret: undefined }, undefined],
          [{ proof: mine.proof, secret: "" }, undefined],
          [{ proof: undefined, secret: mine.secret }, undefined],
          [{ proof: "v1.AAAA", secret: mine.secret }, undefined],
          [
            { proof: `${mine.proof.slice(0, -4)}AAAA`, secret: mine.secret },
            undefined,
          ],
          [mine, Date.now() + 31 * MINUTE],
        ] as const) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(join(o, account.name, at)).resolves.toStrictEqual({
            status: "stale",
          });
        }
        await expect(written()).resolves.toStrictEqual(before);
        await expect(join(mine, account.name)).resolves.toMatchObject({
          status: "in",
        });
      },
      LATE
    );

    it(
      "takes no proof made to link an account",
      async () => {
        const invited = await inviteFor();
        const joined = await people.join(invited.code, someone().name);
        if ("error" in joined) {
          throw new Error(joined.error);
        }
        const me = {
          device: deviceIdOf(joined.key) ?? "",
          personId: joined.person.id,
        };
        someone();
        const left = await company.leave({ me, ticket: company.ticket(me) });
        if (left.status !== "go") {
          throw new Error(left.status);
        }
        const { searchParams } = await FakeOidc.visit(left.url);
        const came = await company.back({
          label: LABEL,
          me,
          said: {
            code: searchParams.get("code"),
            error: null,
            issuer: null,
            state: searchParams.get("state"),
          },
          visit: left.visit,
        });
        if (came.status !== "confirm") {
          throw new Error(came.status);
        }
        for (const secret of [me.device, me.personId]) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(
            join({ proof: came.proof, secret }, "Outra")
          ).resolves.toStrictEqual({ status: "stale" });
        }
        // Nor does a page to join link anything to who is already in.
        const page = await welcomed(await codeFor());
        await expect(company.confirm(me, page.proof)).resolves.toStrictEqual({
          status: "stale",
        });
      },
      LATE
    );
  });

  describe("at the same moment", () => {
    it(
      "makes one person of two clicks, both in",
      async () => {
        const account = someone();
        const { code } = await inviteFor(account.email);
        const page = await welcomed(code);
        const both = await Promise.all([
          join(page, account.name),
          join(page, `${account.name} de novo`),
        ]);
        const [one, two] = await Promise.all(both.map(personOf));
        expect(one).toBe(two);
      },
      LATE
    );

    it(
      "counts each second click before the next one opens",
      async () => {
        const account = someone();
        const { code } = await inviteFor(account.email);
        const page = await welcomed(code);
        const at = Date.now();
        const person = await personOf(await join(page, account.name, at));
        const clicks = KEYS + 1;
        const waiting = async (which: string): Promise<boolean> => {
          const found = await rowsOf(
            `SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
              AND wait_event_type = 'Lock' AND wait_event ${which} 'advisory'`
          );
          return found.length === clicks;
        };
        const [first, last] = [await pool.connect(), await pool.connect()];
        try {
          // None goes on before all are here, and no key is written before all
          // have come as far as they can: they never take turns by luck.
          await first.query("BEGIN");
          await shareAdministration(first);
          await last.query("BEGIN");
          await last.query("LOCK TABLE person_keys IN SHARE MODE");
          const coming = Promise.all(
            Array.from(
              { length: clicks },
              async () => await join(page, account.name, at)
            )
          );
          await waitFor(
            "every click at the door",
            async () => await waiting("=")
          );
          await first.query("COMMIT");
          await waitFor(
            "every click at its key",
            async () => await waiting("<>")
          );
          await last.query("COMMIT");
          const done = await coming;
          expect(done.map(({ status }) => status).toSorted()).toStrictEqual([
            "enough",
            "enough",
            "in",
            "in",
            "in",
            "in",
          ]);
        } finally {
          await first.query("ROLLBACK");
          await last.query("ROLLBACK");
          first.release();
          last.release();
        }
        await expect(keysOf(person)).resolves.toStrictEqual([{ keys: KEYS }]);
      },
      LATE
    );

    it(
      "opens nothing for a second click when the account is unlinked meanwhile",
      async () => {
        const account = someone();
        const { code } = await inviteFor(account.email);
        const page = await welcomed(code);
        const at = Date.now();
        const person = await personOf(await join(page, account.name, at));
        const other = await pool.connect();
        try {
          // The click finds the account, and waits for this before it counts.
          await other.query("BEGIN");
          await other.query(
            "DELETE FROM company_accounts WHERE person_id = $1",
            [person]
          );
          const second = join(page, account.name, at + 1);
          await waitFor("the click at the account", async () => {
            const found = await rowsOf(
              `SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
                AND wait_event_type = 'Lock' AND wait_event <> 'advisory'`
            );
            return found.length === 1;
          });
          await other.query("COMMIT");
          await expect(second).resolves.toStrictEqual({ status: "stale" });
        } finally {
          await other.query("ROLLBACK");
          other.release();
        }
        await expect(keysOf(person)).resolves.toStrictEqual([{ keys: 1 }]);
      },
      LATE
    );

    it(
      "lets one of two accounts in by the same invite",
      async () => {
        const { code } = await inviteFor();
        const pages = [];
        for (const account of [someone(), someone()]) {
          provider.account = account;
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          pages.push({ name: account.name, page: await welcomed(code) });
        }
        const done = await Promise.all(
          pages.map(async ({ name, page }) => await join(page, name))
        );
        expect(done.map(({ status }) => status).toSorted()).toStrictEqual([
          "gone",
          "in",
        ]);
      },
      LATE
    );

    it(
      "spends one of two invites for the same account",
      async () => {
        const account = someone();
        const invites = [await inviteFor(), await inviteFor()];
        const pages: Welcomed[] = [];
        for (const { code } of invites) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          pages.push(await welcomed(code));
        }
        const done = await Promise.all(
          pages.map(async (page) => await join(page, account.name))
        );
        const [one, two] = await Promise.all(done.map(personOf));
        expect(one).toBe(two);
        const open = await Promise.all(
          invites.map(async ({ id }) => await isOpen(id))
        );
        expect(open.filter(Boolean)).toHaveLength(1);
      },
      LATE
    );

    it(
      "leaves no one half in when the invite is taken back",
      async () => {
        for (let round = 0; round < 5; round += 1) {
          const account = someone();
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const { code, id } = await inviteFor(account.email);
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const page = await welcomed(code);
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const [done, [taken]] = await Promise.all([
            join(page, account.name),
            Promise.allSettled([admin.revokeInvite(FIXTURE.owner, id)]),
          ]);
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const kept = await rowsOf(
            "SELECT 1 FROM company_accounts WHERE subject = $1",
            account.sub
          );
          expect({ kept: kept.length, status: done.status }).toStrictEqual(
            done.status === "in"
              ? { kept: 1, status: "in" }
              : { kept: 0, status: "gone" }
          );
          // Only one of the two gets the invite, and the other hears so.
          expect(taken).toMatchObject(
            done.status === "in"
              ? { reason: { code: "not-found" }, status: "rejected" }
              : { status: "fulfilled" }
          );
        }
      },
      LATE
    );
  });
});
