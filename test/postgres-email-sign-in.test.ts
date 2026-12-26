// Signing in with a code sent by email (docs/adr/0013), against a real
// PostgreSQL: who gets a code, what one opens, how often, and what is kept of
// it. The pages and the server's log are test/postgres-email-web.test.ts. They
// start PostgreSQL in Docker, so they run only with POSTGRES_PROOF=1.
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { Mail } from "../src/core/mail/mailer";
import { MailRefusedError } from "../src/core/mail/mailer";
import { hashSecret } from "../src/core/people-rules";
import { PostgresAdministration } from "../src/core/postgres/administration";
import { PostgresDevices } from "../src/core/postgres/devices";
import { EmailOutbox } from "../src/core/postgres/email-outbox";
import { emailSecrets } from "../src/core/postgres/email-secrets";
import type { EmailSecrets } from "../src/core/postgres/email-secrets";
import { EmailSignIn } from "../src/core/postgres/email-sign-in";
import { rememberBrowser } from "../src/core/postgres/known-browsers";
import { PostgresMyEmail } from "../src/core/postgres/my-email";
import { PostgresPeople } from "../src/core/postgres/people";
import { reconcile } from "../src/core/postgres/restore";
import { emailText } from "../src/server/sign-in-email";
import type { Person } from "../src/shared/types";
import { Gate } from "./helpers/gate";
import { waitFor } from "./helpers/postgres-page";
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
// How long the same yes sent again still opens.
const AGAIN = 10_000;
const DAY = 24 * 60 * MINUTE;
const LATE = 60_000;

interface Asker {
  ip: string;
  known?: string;
}

let alpha: ProofInstallation;
let pool: Pool;
let root = "";
let people: PostgresPeople;
let admin: PostgresAdministration;
let secrets: EmailSecrets;
let signIn: EmailSignIn;
let mine: PostgresMyEmail;
let outbox: EmailOutbox;
let mails: (Mail & { code: string })[] = [];
let failure: Error | undefined;
let log: string[] = [];
let count = 0;
// Whose pages were told that the code they wait for could go, or could not.
let told: string[] = [];

// Each test asks from a network of its own, so none spends another's limits.
const network = (): Asker => {
  count += 1;
  return { ip: `198.51.${count % 250}.${Math.floor(count / 250) + 1}` };
};
const address = (): string => `pessoa-${randomUUID().slice(0, 8)}@example.com`;

const queueEmpty = async (): Promise<boolean> => {
  const { rowCount } = await pool.query(
    "SELECT 1 FROM email_outbox WHERE expires_at > $1",
    [Date.now()]
  );
  return rowCount === 0;
};
// A message from a test's own clock may be due later: it goes now.
const emptied = async (): Promise<void> => {
  await pool.query("UPDATE email_outbox SET next_at = 0 WHERE attempts = 0");
  outbox.kick();
  await waitFor("an empty queue", queueEmpty);
};
const mailsTo = (email: string) => mails.filter((mail) => mail.to === email);
const lastCode = (email: string): string => mailsTo(email).at(-1)?.code ?? "";
const other = (code: string): string =>
  code === "111111" ? "222222" : "111111";

const request = (email: string, asker = network()) => ({
  ...asker,
  device: "Chrome · macOS",
  email,
  lang: "en" as const,
});

// Asks, and gives the secret this browser got.
async function ask(email: string, now?: number): Promise<string> {
  const asked = await signIn.ask(request(email), undefined, now);
  if (asked.status !== "sent") {
    throw new Error(`asking answered ${asked.status}`);
  }
  await emptied();
  return asked.flow;
}

const invited = async (email?: string) =>
  await admin.createInvite(FIXTURE.owner, {
    role: "member",
    ...(email === undefined ? {} : { email }),
  });

async function newcomer(): Promise<{ key: string; person: Person }> {
  const { code } = await invited();
  count += 1;
  const joined = await people.join(code, `Pessoa Ficticia ${count}`);
  if ("error" in joined) {
    throw new Error(joined.error);
  }
  return joined;
}

const confirming = (person: Person, email: string, device = "d_first") => ({
  device,
  email,
  from: "Chrome · macOS",
  lang: "en" as const,
  personId: person.id,
});

// Someone here who set their address and proved it, as Settings does.
async function resident(email = address()) {
  const { key, person } = await newcomer();
  await mine.ask(confirming(person, email));
  await emptied();
  const done = await mine.confirm(confirming(person, email), lastCode(email));
  expect(done).toMatchObject({ email, status: "done" });
  mails = [];
  return { email, key, person };
}

const keysOf = async (person: Person): Promise<number> => {
  const { rowCount } = await pool.query(
    "SELECT 1 FROM person_keys WHERE person_id = $1",
    [person.id]
  );
  return rowCount ?? 0;
};

const browsersOf = async (person: Person): Promise<number> => {
  const { rowCount } = await pool.query(
    "SELECT 1 FROM known_browsers WHERE person_id = $1",
    [person.id]
  );
  return rowCount ?? 0;
};

const everyKey = async (): Promise<unknown[]> => {
  const { rows } = await pool.query<{ hash: string }>(
    "SELECT hash FROM person_keys ORDER BY 1"
  );
  return rows;
};

// `times` of these at once: none goes on before all are at `lock`, so they never
// take turns by luck.
async function together<T>(
  times: number,
  one: () => Promise<T>,
  lock: { params?: string[]; sql: string }
): Promise<T[]> {
  const first = await pool.connect();
  try {
    await first.query("BEGIN");
    await first.query(lock.sql, lock.params);
    const all = Promise.all(Array.from({ length: times }, one));
    await waitFor("every one at the lock", async () => {
      const { rowCount } = await pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"
      );
      return rowCount === times;
    });
    await first.query("COMMIT");
    return await all;
  } finally {
    await first.query("ROLLBACK");
    first.release();
  }
}
const atRequest = (flow: string | undefined) => ({
  params: [hashSecret(flow ?? "")],
  sql: "SELECT 1 FROM email_codes WHERE id = $1 FOR UPDATE",
});

// The secret of a request whose address was proved, with an invite waiting.
async function proved(email: string): Promise<string | undefined> {
  const flow = await ask(email);
  const used = await signIn.use(flow, lastCode(email), "x");
  return used.status === "join" ? used.flow : undefined;
}

// Someone's yes, with their name, on the page that shows the invite `shown`.
const say = async (
  flow: string | undefined,
  name: string,
  shown: string | undefined
) => await signIn.join(flow, name, { label: "x", lang: "en", shown });

// The same on the page as it is now.
const sayNow = async (flow: string | undefined, name: string) => {
  const { shown } = await signIn.invite(flow);
  return await say(flow, name, shown);
};

const sender = (): EmailOutbox =>
  new EmailOutbox(pool, {
    log: (line) => {
      log.push(line);
    },
    mailer: {
      close: () => {
        mails = [];
      },
      send: async (mail) => {
        await Promise.resolve();
        if (failure) {
          throw failure;
        }
        const code = /^\d{6}$/mu.exec(mail.text)?.[0] ?? "";
        mails.push({ ...mail, code });
      },
    },
    secrets,
    told: (personId) => {
      told.push(personId);
    },
    write: emailText,
  });

// These requests as if chance had given them all the same code.
const sameCode = async (
  flows: readonly string[],
  code: string
): Promise<void> => {
  for (const flow of flows) {
    const id = hashSecret(flow);
    // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
    await pool.query("UPDATE email_codes SET code_hash = $2 WHERE id = $1", [
      id,
      secrets.codeHash(id, code),
    ]);
  }
};

// Someone new with an invite waiting, who asked for a code.
async function guest(now?: number) {
  const email = address();
  await invited(email);
  const flow = await ask(email, now);
  return { code: lastCode(email), email, flow };
}

// Asks without waking the queue.
const quietly = (): EmailSignIn =>
  new EmailSignIn(pool, {
    kick: () => {
      count += 1;
    },
    people,
    secrets,
  });

// How many of these requests, made together, got a code.
async function sentAt(
  now: number,
  email: string,
  askers: readonly Asker[]
): Promise<number> {
  const asked = await Promise.all(
    askers.map(
      async (asker) => await signIn.ask(request(email, asker), undefined, now)
    )
  );
  return asked.filter(({ status }) => status === "sent").length;
}

// A browser that came in with a code: its key, its device, and the secret it keeps.
async function browserOf(email: string, person: Person, before?: string) {
  const flow = await ask(email);
  const label = `navegador ${randomUUID()}`;
  const used = await signIn.use(flow, lastCode(email), label);
  if (used.status !== "in") {
    throw new Error(used.status);
  }
  const known = await signIn.remember(used.key, before);
  const listed = await new PostgresDevices(pool).list(person.id);
  const device = listed.find((d) => d.label === label)?.id ?? "";
  return { device, key: used.key, known };
}

// Whether this secret counts apart: the address's own limit is spent, so only a
// browser that signed in before still gets a code.
async function countsApart(email: string, known: string): Promise<boolean> {
  const now = Date.now();
  await sentAt(now, email, Array.from({ length: 31 }, network));
  const asked = await signIn.ask(
    request(email, { ...network(), known }),
    undefined,
    now
  );
  await pool.query("DELETE FROM email_limits");
  await emptied();
  return asked.status === "sent";
}

const openInvites = async (email: string): Promise<number> => {
  const { rowCount } = await pool.query(
    "SELECT 1 FROM invites WHERE email = $1",
    [email]
  );
  return rowCount ?? 0;
};

// An invite for an address that is someone's, however it got there.
const besides = async (email: string): Promise<string> => {
  const { id } = await admin.createInvite(FIXTURE.owner, { role: "admin" });
  await pool.query("UPDATE invites SET email = $2 WHERE hash = $1", [
    id,
    email,
  ]);
  return id;
};

// A subscription this person signed in to and lets answer everyone.
const lends = async (person: Person): Promise<string> => {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO ai_accounts (id, provider, name, signed_in_at, created_at, owner, audience)
     VALUES ($1, 'anthropic', $2, 1, 1, $3, 'everyone')`,
    [id, `Claude ${id.slice(0, 8)}`, person.id]
  );
  return id;
};
const lentTo = async (account: string): Promise<string | undefined> => {
  const { rows } = await pool.query<{ audience: string }>(
    "SELECT audience FROM ai_accounts WHERE id = $1",
    [account]
  );
  return rows[0]?.audience;
};

// Why invites were taken back, as the team's history has it.
const revokedFor = async (id: string): Promise<unknown[]> => {
  const { rows } = await pool.query<{ detail: unknown; person_id: string }>(
    "SELECT person_id, detail::jsonb AS detail FROM activity WHERE kind = 'invite.revoked' AND target = $1",
    [id]
  );
  return rows;
};

// How many came in by an invite for a person's address while they were removed,
// and with a second try after. The address was proved before, as on a page left
// open at the name.
async function joinedBeside(joinFirst: boolean): Promise<number> {
  const { email, person } = await resident();
  await besides(email);
  await ask(email);
  const flow = randomBytes(32).toString("base64url");
  await pool.query(
    "UPDATE email_codes SET id = $1, proven_at = created_at WHERE email = $2",
    [hashSecret(flow), email]
  );
  count += 1;
  const name = `Pessoa Ficticia ${count}`;
  const { shown } = await signIn.invite(flow);
  expect(shown).toBeDefined();
  const join = async () => await say(flow, name, shown);
  const remove = async () => await admin.removePerson(FIXTURE.owner, person.id);
  const both = await Promise.all(
    joinFirst ? [join(), remove()] : [remove(), join()]
  );
  return [...both, await join()].filter((x) => "key" in x).length;
}

describe.skipIf(!PROOF)("signing in by email on PostgreSQL", () => {
  beforeAll(async () => {
    root = path.join(mkdtempSync(path.join(tmpdir(), "pg-email-")), "proof");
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
    secrets = emailSecrets(randomBytes(32), alpha.identity.id);
    outbox = sender();
    const kick = (): void => {
      outbox.kick();
    };
    signIn = new EmailSignIn(pool, { kick, people, secrets });
    mine = new PostgresMyEmail(pool, { kick, secrets });
  }, 300_000);

  afterAll(async () => {
    await outbox.stop();
    await pool.end();
    if (existsSync(path.join(root, "proof.json"))) {
      await cleanProof(root);
    }
    discardRevocations(defaultRevocations(root));
  }, 120_000);

  describe("a code", () => {
    it(
      "opens one key of the person's own, which their devices list and can take out",
      async () => {
        const { email, person } = await resident();
        const flow = await ask(email);
        const used = await signIn.use(flow, lastCode(email), "Mac de Ana");
        if (used.status !== "in") {
          throw new Error(`the code answered ${used.status}`);
        }
        await expect(people.authenticate(used.key)).resolves.toMatchObject({
          id: person.id,
        });
        const devices = new PostgresDevices(pool);
        const listed = await devices.list(person.id);
        const device = listed.find(({ label }) => label === "Mac de Ana");
        await expect(
          devices.remove(person.id, device?.id ?? "")
        ).resolves.toBeTruthy();
        await expect(people.authenticate(used.key)).resolves.toBeUndefined();
      },
      LATE
    );

    it(
      "makes one device of the same one sent many times at once, and lets each in",
      async () => {
        const { email, person } = await resident();
        const flow = await ask(email);
        const before = await keysOf(person);
        const code = lastCode(email);
        const uses = await together(
          6,
          async () => await signIn.use(flow, code, "x"),
          atRequest(flow)
        );
        const [first] = uses;
        expect(first).toMatchObject({ status: "in" });
        expect(uses).toStrictEqual(uses.map(() => first));
        await expect(keysOf(person)).resolves.toBe(before + 1);
        // And counts apart as one browser.
        const key = first?.status === "in" ? first.key : "";
        const known = await signIn.remember(key, undefined);
        for (const had of [undefined, known]) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(signIn.remember(key, had)).resolves.toBe(known);
        }
        await expect(browsersOf(person)).resolves.toBe(1);
      },
      LATE
    );

    it(
      "opens again for ten seconds, either way the clock is set, and makes no key later",
      async () => {
        const { email, person } = await resident();
        const at = Date.now() + MINUTE;
        for (const [now, status] of [
          [at + AGAIN - 1, "in"],
          [at - AGAIN + 1, "in"],
          [at + AGAIN, "gone"],
          [at - AGAIN, "gone"],
          [at - MINUTE, "gone"],
        ] as const) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const flow = await ask(email, at - MINUTE);
          const code = lastCode(email);
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const first = await signIn.use(flow, code, "x", at);
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const keys = await keysOf(person);
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const second = await signIn.use(flow, code, "x", now);
          expect({ at: now - at, second }).toStrictEqual({
            at: now - at,
            second: status === "in" ? first : { status },
          });
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(keysOf(person)).resolves.toBe(keys);
        }
      },
      LATE
    );

    it(
      "lets someone in when the clock was set back since they asked",
      async () => {
        const { email } = await resident();
        const now = Date.now();
        const flow = await ask(email, now);
        const code = lastCode(email);
        const first = await signIn.use(flow, code, "x", now - MINUTE);
        expect(first).toMatchObject({ status: "in" });
        await expect(
          signIn.use(flow, code, "x", now - MINUTE)
        ).resolves.toStrictEqual(first);
      },
      LATE
    );

    it(
      "is over with one wrong try, once it let someone in",
      async () => {
        const { email, person } = await resident();
        const flow = await ask(email);
        const code = lastCode(email);
        await signIn.use(flow, code, "x");
        const keys = await keysOf(person);
        // As the right one always read later: nobody learns that someone came in.
        // Then not even the right one opens, so there is nothing to go on guessing.
        for (const said of [other(code), code]) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(signIn.use(flow, said, "x")).resolves.toStrictEqual({
            status: "gone",
          });
        }
        await expect(keysOf(person)).resolves.toBe(keys);
      },
      LATE
    );

    it(
      "gives a key that the browser's secret and the code don't tell by themselves",
      async () => {
        const { email } = await resident();
        const flow = await ask(email);
        const code = lastCode(email);
        await signIn.use(flow, code, "x");
        // The same installation under another server.key.
        const elsewhere = new EmailSignIn(pool, {
          kick: () => {
            count += 1;
          },
          people,
          secrets: emailSecrets(randomBytes(32), alpha.identity.id),
        });
        await expect(elsewhere.use(flow, code, "x")).resolves.toStrictEqual({
          status: "gone",
        });
      },
      LATE
    );

    it(
      "gives each of two people a key of their own, when their codes are the same",
      async () => {
        const [ana, bia] = [await resident(), await resident()];
        const flows = [await ask(ana.email), await ask(bia.email)];
        const code = "123456";
        await sameCode(flows, code);
        const keys: string[] = [];
        for (const flow of flows) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const used = await signIn.use(flow, code, "x");
          keys.push(used.status === "in" ? used.key : used.status);
        }
        expect(new Set(keys).size).toBe(2);
        for (const [i, { person }] of [ana, bia].entries()) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(
            people.authenticate(keys[i] ?? "")
          ).resolves.toMatchObject({ id: person.id });
        }
      },
      LATE
    );

    it(
      "leaves a request that let someone in good for nothing else",
      async () => {
        const { email } = await resident();
        const flow = await ask(email);
        const code = lastCode(email);
        // Before its message left: that goes with the code.
        await pool.query(
          `INSERT INTO email_outbox (id, kind, email, code_id, lang, sealed, next_at, created_at, expires_at)
           VALUES ($1, 'sign-in', $2, $3, 'en', '', 9999999999999, 1, 9999999999999)`,
          [randomUUID(), email, hashSecret(flow)]
        );
        await signIn.use(flow, code, "x");
        const { rows } = await pool.query(
          `SELECT code_hash, expires_at - proven_at AS stays,
                  (SELECT count(*)::int FROM email_outbox WHERE code_id = c.id) AS waiting
             FROM email_codes c WHERE id = $1`,
          [hashSecret(flow)]
        );
        expect(rows).toStrictEqual([
          { code_hash: "", stays: String(AGAIN), waiting: 0 },
        ]);
        // The page opened again asks for the code, as before it was sent, and says
        // nothing more, even with an invite left for the address. Another code may
        // be asked for at once.
        await besides(email);
        await expect(signIn.flow(flow)).resolves.toMatchObject({
          email,
          proven: false,
          resendAt: 0,
        });
        await expect(signIn.invite(flow)).resolves.toStrictEqual({ info: {} });
        // Asking for another code ends it.
        const next = await signIn.ask(request(email), flow);
        await emptied();
        expect(next).toMatchObject({ status: "sent" });
        await expect(signIn.use(flow, code, "x")).resolves.toStrictEqual({
          status: "gone",
        });
      },
      LATE
    );

    it(
      "opens nothing for a browser other than the one that asked",
      async () => {
        const { email } = await resident();
        await ask(email);
        const code = lastCode(email);
        const theirs = await ask(address());
        await expect(signIn.use(theirs, code, "x")).resolves.toMatchObject({
          status: "wrong",
        });
        const made = randomBytes(32).toString("base64url");
        for (const flow of [undefined, "", made, hashSecret(made)]) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(signIn.use(flow, code, "x")).resolves.toStrictEqual({
            status: "gone",
          });
        }
      },
      LATE
    );

    it(
      "for confirming an address signs nobody in",
      async () => {
        const { email, person } = await resident();
        const next = address();
        await mine.ask(confirming(person, next));
        await emptied();
        // Even if someone held the secret its row is named after.
        const secret = randomBytes(32).toString("base64url");
        await pool.query(
          "UPDATE email_codes SET id = $1, email = $2 WHERE person_id = $3",
          [hashSecret(secret), email, person.id]
        );
        await expect(
          signIn.use(secret, lastCode(next), "x")
        ).resolves.toStrictEqual({ status: "gone" });
      },
      LATE
    );

    it(
      "is over after ten minutes",
      async () => {
        const { email } = await resident();
        const now = Date.now();
        const flow = await ask(email, now);
        const code = lastCode(email);
        await expect(
          signIn.use(flow, code, "x", now + 10 * MINUTE)
        ).resolves.toStrictEqual({ status: "gone" });
        await expect(
          signIn.use(flow, code, "x", now + 10 * MINUTE - 1)
        ).resolves.toMatchObject({ status: "in" });
      },
      LATE
    );

    it(
      "takes five tries, also at once, and then opens nothing",
      async () => {
        const { email } = await resident();
        const flow = await ask(email);
        const code = lastCode(email);
        const tries = await Promise.all(
          Array.from(
            { length: 5 },
            async () => await signIn.use(flow, other(code), "x")
          )
        );
        const left = tries.map((used) => ("left" in used ? used.left : -1));
        expect(left.toSorted((a, b) => a - b)).toStrictEqual([0, 1, 2, 3, 4]);
        await expect(signIn.use(flow, code, "x")).resolves.toStrictEqual({
          status: "gone",
        });
      },
      LATE
    );

    it(
      "is replaced by the next one this browser asks for, never by someone else's asking",
      async () => {
        const { email } = await resident();
        const now = Date.now();
        const first = await ask(email, now - MINUTE);
        const code = lastCode(email);
        await ask(email);
        await expect(signIn.flow(first)).resolves.toMatchObject({ email });
        const again = await signIn.ask(request(email), first, now);
        await emptied();
        if (again.status !== "sent") {
          throw new Error(again.status);
        }
        await expect(signIn.use(first, code, "x")).resolves.toStrictEqual({
          status: "gone",
        });
        // The secret is new: one planted in this browser opens nothing.
        expect(again.flow).not.toBe(first);
        await expect(
          signIn.use(again.flow, lastCode(email), "x")
        ).resolves.toMatchObject({ status: "in" });
      },
      LATE
    );

    it(
      "is not sent again before half a minute, and the one sent still works",
      async () => {
        const { email } = await resident();
        const flow = await ask(email);
        const again = await signIn.ask(request(email), flow);
        await emptied();
        expect(again).toMatchObject({ email, status: "early" });
        expect(mailsTo(email)).toHaveLength(1);
        await expect(
          signIn.use(flow, lastCode(email), "x")
        ).resolves.toMatchObject({ status: "in" });
      },
      LATE
    );
  });

  describe("the same code again", () => {
    // What happens to whoever came in, before a second click of theirs.
    it.each([
      [
        "suspended",
        async (person: Person) => {
          await admin.suspendPerson(FIXTURE.owner, person.id);
        },
      ],
      [
        "suspended and reactivated",
        async (person: Person) => {
          await admin.suspendPerson(FIXTURE.owner, person.id);
          await admin.reactivatePerson(FIXTURE.owner, person.id);
        },
      ],
      [
        "removed",
        async (person: Person) => {
          await admin.removePerson(FIXTURE.owner, person.id);
        },
      ],
      [
        "disconnected from that device",
        async (person: Person) => {
          const devices = new PostgresDevices(pool);
          const listed = await devices.list(person.id);
          const id = listed.find(({ label }) => label === "clicked")?.id ?? "";
          await devices.remove(person.id, id);
        },
      ],
      [
        "at another address, and this one is someone else's",
        async (person: Person, email: string) => {
          await pool.query(
            "UPDATE person_emails SET email = $2 WHERE person_id = $1",
            [person.id, address()]
          );
          await resident(email);
        },
      ],
    ] as const)(
      "opens nothing for someone %s meanwhile",
      async (_what, happens) => {
        const { email, person } = await resident();
        const flow = await ask(email);
        const code = lastCode(email);
        await expect(signIn.use(flow, code, "clicked")).resolves.toMatchObject({
          status: "in",
        });
        await happens(person, email);
        const before = await everyKey();
        await expect(signIn.use(flow, code, "x")).resolves.toStrictEqual({
          status: "gone",
        });
        await expect(everyKey()).resolves.toStrictEqual(before);
      },
      LATE
    );
  });

  describe("the same code again, from someone invited", () => {
    it(
      "leads each of many sent at once to the same page, where one name lets them in",
      async () => {
        const { code, email, flow } = await guest();
        const uses = await together(
          6,
          async () => await signIn.use(flow, code, "x"),
          atRequest(flow)
        );
        const [first] = uses;
        expect(first).toMatchObject({ status: "join" });
        expect(uses).toStrictEqual(uses.map(() => first));
        const proof = first?.status === "join" ? first.flow : undefined;
        expect(proof).toMatch(/^[\w-]{43}$/u);
        expect(proof).not.toBe(flow);
        await expect(signIn.flow(proof)).resolves.toMatchObject({
          email,
          proven: true,
        });
        count += 1;
        await expect(
          sayNow(proof, `Pessoa Ficticia ${count}`)
        ).resolves.toMatchObject({ person: { role: "member" } });
        // In by now: the page starts over, and the code of before leads nowhere.
        await expect(signIn.flow(proof)).resolves.toBeUndefined();
        await expect(signIn.use(flow, code, "x")).resolves.toStrictEqual({
          status: "gone",
        });
      },
      LATE
    );

    it(
      "does so for ten seconds, either way the clock is set",
      async () => {
        const at = Date.now() + MINUTE;
        for (const [now, status] of [
          [at + AGAIN - 1, "join"],
          [at - AGAIN + 1, "join"],
          [at + AGAIN, "gone"],
          [at - AGAIN, "gone"],
          [at - MINUTE, "gone"],
        ] as const) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const { code, flow } = await guest(at - MINUTE);
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const first = await signIn.use(flow, code, "x", at);
          expect(first).toMatchObject({ status: "join" });
          // The page opened again asks for the code only while it still opens.
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const page = await signIn.flow(flow, now);
          expect({ asks: page?.proven === false, at: now - at }).toStrictEqual({
            asks: status === "join",
            at: now - at,
          });
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const second = await signIn.use(flow, code, "x", now);
          expect({ at: now - at, second }).toStrictEqual({
            at: now - at,
            second: status === "join" ? first : { status },
          });
        }
      },
      LATE
    );

    it(
      "is over with one wrong try, which takes nothing from who had it right",
      async () => {
        const { code, flow } = await guest();
        const used = await signIn.use(flow, code, "x");
        for (const said of [other(code), code]) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(signIn.use(flow, said, "x")).resolves.toStrictEqual({
            status: "gone",
          });
        }
        const proof = used.status === "join" ? used.flow : undefined;
        await expect(signIn.invite(proof)).resolves.toMatchObject({
          info: { role: "member" },
        });
      },
      LATE
    );

    it(
      "tells nothing to whoever holds only the first secret, or only the code",
      async () => {
        const { code, email, flow } = await guest();
        const used = await signIn.use(flow, code, "x");
        const proof = used.status === "join" ? used.flow : undefined;
        const { shown } = await signIn.invite(proof);
        // Nothing of the code is left in either row.
        const { rows } = await pool.query(
          "SELECT code_hash FROM email_codes WHERE email = $1 ORDER BY 1",
          [email]
        );
        expect(rows).toStrictEqual([
          { code_hash: "" },
          { code_hash: "proved" },
        ]);
        // The first secret, within the ten seconds: a page that asks for the code.
        await expect(signIn.flow(flow)).resolves.toMatchObject({
          email,
          proven: false,
        });
        await expect(signIn.invite(flow)).resolves.toStrictEqual({ info: {} });
        count += 1;
        await expect(
          say(flow, `Pessoa Ficticia ${count}`, shown)
        ).resolves.toHaveProperty("error");
        // The code, in another browser.
        const theirs = await ask(address());
        await expect(signIn.use(theirs, code, "x")).resolves.toMatchObject({
          status: "wrong",
        });
      },
      LATE
    );

    it(
      "leads nowhere without this server's key, nor once they went back to the address",
      async () => {
        const [ana, bia] = [await guest(), await guest()];
        await signIn.use(ana.flow, ana.code, "x");
        // The same installation under another server.key.
        const elsewhere = new EmailSignIn(pool, {
          kick: () => {
            count += 1;
          },
          people,
          secrets: emailSecrets(randomBytes(32), alpha.identity.id),
        });
        await expect(
          elsewhere.use(ana.flow, ana.code, "x")
        ).resolves.toStrictEqual({ status: "gone" });
        const used = await signIn.use(bia.flow, bia.code, "x");
        await signIn.forget(used.status === "join" ? used.flow : undefined);
        await expect(
          signIn.use(bia.flow, bia.code, "x")
        ).resolves.toStrictEqual({ status: "gone" });
      },
      LATE
    );

    it(
      "leads each of two people to a page of their own, when their codes are the same",
      async () => {
        const [ana, bia] = [await guest(), await guest()];
        const code = "123456";
        await sameCode([ana.flow, bia.flow], code);
        for (const { email, flow } of [ana, bia]) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const used = await signIn.use(flow, code, "x");
          const proof = used.status === "join" ? used.flow : undefined;
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(signIn.flow(proof)).resolves.toMatchObject({
            email,
            proven: true,
          });
        }
      },
      LATE
    );

    it(
      "leads to the name with the clock set back over half an hour since they asked",
      async () => {
        const now = Date.now();
        const { code, flow } = await guest(now);
        const back = now - 31 * MINUTE;
        const first = await signIn.use(flow, code, "x", back);
        expect(first).toMatchObject({ status: "join" });
        await expect(signIn.use(flow, code, "x", back)).resolves.toStrictEqual(
          first
        );
        const proof = first.status === "join" ? first.flow : undefined;
        // Half an hour by the clock as it is now, and no more.
        await expect(signIn.flow(proof, back)).resolves.toMatchObject({
          expiresAt: back + 30 * MINUTE,
          proven: true,
        });
      },
      LATE
    );
  });

  describe("who may come in", () => {
    it(
      "answers the same for an address known, unknown, suspended or removed, and writes only to who may come in",
      async () => {
        const [known, suspended, removed] = [
          await resident(),
          await resident(),
          await resident(),
        ];
        await admin.suspendPerson(FIXTURE.owner, suspended.person.id);
        await admin.removePerson(FIXTURE.owner, removed.person.id);
        const now = Date.now();
        const emails = [known.email, address(), suspended.email, removed.email];
        const answers = [];
        for (const email of emails) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const asked = await signIn.ask(request(email), undefined, now);
          answers.push({ ...asked, email: "", flow: "" });
        }
        await emptied();
        expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
        expect(emails.map((email) => mailsTo(email).length)).toStrictEqual([
          1, 0, 0, 0,
        ]);
      },
      LATE
    );

    it(
      "does the same work in the database for an address known or not, so nothing shows in the time",
      async () => {
        const { email } = await resident();
        const quiet = quietly();
        await emptied();
        const query = vi.spyOn(Client.prototype, "query");
        const works: string[][] = [];
        for (const asked of [email, address()]) {
          query.mockClear();
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await quiet.ask(request(asked), undefined);
          works.push(query.mock.calls.map(([sql]) => JSON.stringify(sql)));
        }
        query.mockRestore();
        await emptied();
        expect(works[0]?.length).toBeGreaterThan(5);
        expect(works[1]).toStrictEqual(works[0]);
      },
      LATE
    );

    it(
      "opens nothing for someone suspended or removed after the code went",
      async () => {
        const [suspended, removed] = [await resident(), await resident()];
        const flows = [await ask(suspended.email), await ask(removed.email)];
        const before = await keysOf(removed.person);
        await admin.suspendPerson(FIXTURE.owner, suspended.person.id);
        await admin.removePerson(FIXTURE.owner, removed.person.id);
        for (const [at, { email, person }] of [suspended, removed].entries()) {
          const code = lastCode(email);
          expect(code).not.toBe("");
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const used = await signIn.use(flows[at], code, "x");
          expect(used).toStrictEqual({ left: 4, status: "wrong" });
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(keysOf(person)).resolves.toBe(at === 0 ? 0 : before);
        }
      },
      LATE
    );

    it(
      "leaves no key behind when a suspension runs beside the code",
      async () => {
        for (let round = 0; round < 6; round += 1) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const { email, person } = await resident();
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const flow = await ask(email);
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await Promise.all([
            signIn.use(flow, lastCode(email), "x"),
            admin.suspendPerson(FIXTURE.owner, person.id),
          ]);
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(keysOf(person)).resolves.toBe(0);
        }
      },
      LATE
    );

    it(
      "holds the person from the check to the key, so a suspension in between takes that key too",
      async () => {
        const { email, person } = await resident();
        const flow = await ask(email);
        const sql = new Pool(connection(alpha, "admin"));
        try {
          // Writing the key takes a second, so the suspension falls right before it.
          await sql.query(`
            CREATE FUNCTION slow_key() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN PERFORM pg_sleep(1); RETURN NEW; END';
            CREATE TRIGGER slow_key BEFORE INSERT ON person_keys FOR EACH ROW EXECUTE FUNCTION slow_key()`);
          const used = signIn.use(flow, lastCode(email), "x");
          await waitFor("the key being written", async () => {
            const { rowCount } = await sql.query(
              "SELECT 1 FROM pg_stat_activity WHERE wait_event = 'PgSleep'"
            );
            return rowCount === 1;
          });
          await admin.suspendPerson(FIXTURE.owner, person.id);
          await expect(used).resolves.toMatchObject({ status: "in" });
        } finally {
          await sql.query("DROP FUNCTION slow_key() CASCADE");
          await sql.end();
        }
        await expect(keysOf(person)).resolves.toBe(0);
      },
      LATE
    );

    it(
      "confirms nothing for someone suspended, and keeps no code of theirs",
      async () => {
        const { person } = await newcomer();
        const email = address();
        await mine.ask(confirming(person, email));
        await emptied();
        await admin.suspendPerson(FIXTURE.owner, person.id);
        const { rowCount } = await pool.query(
          "SELECT 1 FROM email_codes WHERE person_id = $1",
          [person.id]
        );
        expect(rowCount).toBe(0);
        await expect(
          mine.confirm(confirming(person, email), lastCode(email))
        ).rejects.toMatchObject({ name: "AdministrationRefusal" });
        await expect(mine.ask(confirming(person, email))).rejects.toMatchObject(
          { name: "AdministrationRefusal" }
        );
      },
      LATE
    );

    it(
      "takes no code from before a reactivation",
      async () => {
        const { email, person } = await resident();
        const flow = await ask(email, Date.now() - 1000);
        await admin.suspendPerson(FIXTURE.owner, person.id);
        await admin.reactivatePerson(FIXTURE.owner, person.id);
        await expect(
          signIn.use(flow, lastCode(email), "x")
        ).resolves.toMatchObject({ status: "wrong" });
        const newer = await signIn.ask(
          request(email),
          undefined,
          Date.now() + 1000
        );
        await emptied();
        expect(newer.status).toBe("sent");
        expect(mailsTo(email)).toHaveLength(2);
      },
      LATE
    );
  });

  describe("an invite with an email", () => {
    it(
      "is accepted by the code sent there, once, and the address becomes the person's",
      async () => {
        const email = address();
        await invited(email);
        const flow = await ask(email);
        // Before the code, nothing about the invite.
        await expect(signIn.invite(flow)).resolves.toStrictEqual({ info: {} });
        await expect(sayNow(flow, "Bia Ficticia")).resolves.toHaveProperty(
          "error"
        );
        const used = await signIn.use(flow, lastCode(email), "x");
        const proof = used.status === "join" ? used.flow : undefined;
        const { info, shown } = await signIn.invite(proof);
        expect(info).toMatchObject({ role: "member" });
        // Whoever else held the first secret holds nothing now.
        await expect(signIn.invite(flow)).resolves.toStrictEqual({ info: {} });
        await expect(say(flow, "Bia Ficticia", shown)).resolves.toHaveProperty(
          "error"
        );
        await expect(say(proof, "Bia Ficticia", shown)).resolves.toMatchObject({
          person: { name: "Bia Ficticia" },
        });
        const next = await ask(email, Date.now() + 1000);
        await expect(
          signIn.use(next, lastCode(email), "x", Date.now() + 2000)
        ).resolves.toMatchObject({ status: "in" });
      },
      LATE
    );

    it(
      "makes one person of the same yes sent many times at once, and lets each in",
      async () => {
        const email = address();
        await invited(email);
        const flow = await proved(email);
        // Another browser that proved the address too, on the same page.
        const theirs = await proved(email);
        const seen = await signIn.invite(theirs);
        const { shown } = await signIn.invite(flow);
        count += 1;
        const name = `Pessoa Ficticia ${count}`;
        const joins = await together(
          6,
          async () => await say(flow, name, shown),
          atRequest(flow)
        );
        const [made, ...more] = joins.filter((joined) => "person" in joined);
        if (!made || !("person" in made)) {
          throw new Error("nobody came in");
        }
        expect(more).toHaveLength(0);
        const keys = joins.map((joined) => ("key" in joined ? joined.key : ""));
        expect(keys).toStrictEqual(joins.map(() => made.key));
        await expect(people.authenticate(made.key)).resolves.toMatchObject({
          id: made.person.id,
          name,
        });
        await expect(keysOf(made.person)).resolves.toBe(1);
        await expect(say(theirs, name, seen.shown)).resolves.toHaveProperty(
          "error"
        );
        await expect(keysOf(made.person)).resolves.toBe(1);
      },
      LATE
    );

    it(
      "opens again for the same yes for ten seconds, and for no other",
      async () => {
        const at = Date.now();
        for (const [now, other_, opens] of [
          [at + AGAIN - 1, undefined, true],
          [at - AGAIN + 1, undefined, true],
          [at + AGAIN, undefined, false],
          [at - AGAIN, undefined, false],
          // The page of an invite that wasn't the one accepted.
          [at, "another", false],
        ] as const) {
          const email = address();
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await invited(email);
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const flow = await proved(email);
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const { shown } = await signIn.invite(flow);
          count += 1;
          const name = `Pessoa Ficticia ${count}`;
          const more = { label: "x", lang: "en" as const };
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const first = await signIn.join(flow, name, { ...more, shown }, at);
          if (!("person" in first)) {
            throw new Error("nobody came in");
          }
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const second = await signIn.join(
            flow,
            name,
            { ...more, shown: other_ ?? shown },
            now
          );
          const key = "key" in second ? second.key : undefined;
          expect({ key, now }).toStrictEqual({
            key: opens ? first.key : undefined,
            now,
          });
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(keysOf(first.person)).resolves.toBe(1);
        }
      },
      LATE
    );

    it(
      "brings nobody in twice on a request already used, with another invite for its address",
      async () => {
        const email = address();
        await invited(email);
        const flow = await proved(email);
        const { shown } = await signIn.invite(flow);
        count += 1;
        const joined = await say(flow, `Pessoa Ficticia ${count}`, shown);
        if (!("person" in joined)) {
          throw new Error("nobody came in");
        }
        await admin.removePerson(FIXTURE.owner, joined.person.id);
        await invited(email);
        count += 1;
        const name = `Pessoa Ficticia ${count}`;
        await expect(say(flow, name, shown)).resolves.toHaveProperty("error");
        const { rowCount } = await pool.query(
          "SELECT 1 FROM people WHERE name = $1",
          [name]
        );
        expect(rowCount).toBe(0);
      },
      LATE
    );

    it(
      "keeps the time its page had, however often that is opened",
      async () => {
        const email = address();
        await invited(email);
        const now = Date.now();
        const asked = await ask(email, now);
        const used = await signIn.use(asked, lastCode(email), "x", now);
        const flow = used.status === "join" ? used.flow : undefined;
        const half = now + 30 * MINUTE;
        for (const at of [now, now + 10 * MINUTE, half - 1]) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(signIn.flow(flow, at)).resolves.toMatchObject({
            expiresAt: half,
          });
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(signIn.invite(flow, at)).resolves.toHaveProperty(
            "shown"
          );
          // Nor does a yes that had to be put right.
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await signIn.join(
            flow,
            "",
            { label: "x", lang: "en", shown: "another" },
            at
          );
        }
        await expect(signIn.flow(flow, half)).resolves.toBeUndefined();
        await expect(signIn.invite(flow, half)).resolves.toStrictEqual({
          info: {},
        });
      },
      LATE
    );

    it(
      "is never written over an account that exists",
      async () => {
        const { email } = await resident();
        await expect(invited(email)).rejects.toMatchObject({
          code: "email-taken",
        });
        await expect(invited("not an address")).rejects.toMatchObject({
          code: "email-invalid",
        });
      },
      LATE
    );

    it(
      "doesn't bring a suspended person back under another name",
      async () => {
        const email = address();
        await invited(email);
        const { person } = await resident(email);
        await admin.suspendPerson(FIXTURE.owner, person.id);
        await ask(email);
        expect(mailsTo(email)).toHaveLength(0);
      },
      LATE
    );

    it(
      "is over once its address is someone's, with every other one for it",
      async () => {
        // Accepted by the code: the newest is used, the older one goes with it.
        const first = address();
        const older = await invited(first);
        await invited(first);
        const proof = await proved(first);
        count += 1;
        const joined = await sayNow(proof, `Pessoa Ficticia ${count}`);
        const joiner = "person" in joined ? joined.person.id : "";
        await expect(revokedFor(older.id)).resolves.toStrictEqual([
          { detail: { reason: "address-in-use" }, person_id: joiner },
        ]);
        // By a link made for the address, which proves nothing about it.
        const second = address();
        const twin = await invited(second);
        const { code } = await invited(second);
        count += 1;
        await people.join(code, `Pessoa Ficticia ${count}`);
        await expect(revokedFor(twin.id)).resolves.toHaveLength(1);
        // By another link, and the address confirmed later. One past its week
        // goes too: it could be renewed.
        const third = address();
        const [open, late] = [await invited(third), await invited(third)];
        await pool.query("UPDATE invites SET expires_at = 1 WHERE hash = $1", [
          late.id,
        ]);
        const { person } = await resident(third);
        for (const { id } of [open, late]) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(revokedFor(id)).resolves.toStrictEqual([
            { detail: { reason: "address-in-use" }, person_id: person.id },
          ]);
        }
        await expect(
          admin.renewInvite(FIXTURE.owner, late.id)
        ).rejects.toMatchObject({ code: "not-found" });
        for (const email of [first, second, third]) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(openInvites(email)).resolves.toBe(0);
        }
      },
      LATE
    );

    it(
      "opened by its link undoes only what whoever made it could take back",
      async () => {
        const { person: inviter } = await newcomer();
        const { role } = await admin.createRole(FIXTURE.owner, {
          name: "Convida",
          permissions: ["invite_members"],
        });
        await admin.setPersonRoles(FIXTURE.owner, inviter.id, [role.id]);
        const email = address();
        const owners = await admin.createInvite(FIXTURE.owner, {
          email,
          role: "admin",
        });
        const plain = await invited(email);
        await expect(
          admin.revokeInvite(inviter.id, owners.id)
        ).rejects.toMatchObject({ code: "owner-only" });
        const { code } = await admin.createInvite(inviter.id, {
          email,
          role: "member",
        });
        count += 1;
        const joined = await people.join(code, `Pessoa Ficticia ${count}`);
        if ("error" in joined) {
          throw new Error(joined.error);
        }
        await expect(revokedFor(plain.id)).resolves.toHaveLength(1);
        await expect(revokedFor(owners.id)).resolves.toHaveLength(0);
        // Whoever reads that mailbox may still accept it.
        const flow = await ask(email);
        await expect(
          signIn.use(flow, lastCode(email), "x")
        ).resolves.toMatchObject({ status: "join" });
        // Once the address is proved, it goes too, and brings nobody back.
        await mine.ask(confirming(joined.person, email));
        await emptied();
        await mine.confirm(confirming(joined.person, email), lastCode(email));
        await expect(revokedFor(owners.id)).resolves.toStrictEqual([
          { detail: { reason: "address-in-use" }, person_id: joined.person.id },
        ]);
        await admin.removePerson(FIXTURE.owner, joined.person.id);
        mails = [];
        await ask(email, Date.now() + MINUTE);
        expect(mailsTo(email)).toHaveLength(0);
        // The owner's own link undoes one for an admin.
        const another = address();
        const twin = await admin.createInvite(FIXTURE.owner, {
          email: another,
          role: "admin",
        });
        const link = await invited(another);
        count += 1;
        await people.join(link.code, `Pessoa Ficticia ${count}`);
        await expect(revokedFor(twin.id)).resolves.toHaveLength(1);
        // So does whoever proves the address, whatever invite they accept.
        const theirs = address();
        const higher = await admin.createInvite(FIXTURE.owner, {
          email: theirs,
          role: "admin",
        });
        await admin.createInvite(
          inviter.id,
          { email: theirs, role: "member" },
          Date.now() + 1000
        );
        const proof = await proved(theirs);
        count += 1;
        await expect(
          sayNow(proof, `Pessoa Ficticia ${count}`)
        ).resolves.toMatchObject({ person: { role: "member" } });
        await expect(revokedFor(higher.id)).resolves.toHaveLength(1);
      },
      LATE
    );

    it(
      "never brings back a person who was removed, or who left",
      async () => {
        for (const leaves of [false, true]) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const { email, person } = await resident();
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const id = await besides(email);
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const effects = await (leaves
            ? admin.leave(person.id)
            : admin.removePerson(FIXTURE.owner, person.id));
          expect(effects.invitesRevoked).toStrictEqual([id]);
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(revokedFor(id)).resolves.toStrictEqual([
            {
              detail: { reason: "person-removed" },
              person_id: leaves ? person.id : FIXTURE.owner,
            },
          ]);
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await ask(email);
          expect(mailsTo(email)).toHaveLength(0);
        }
      },
      LATE
    );

    it(
      "brings nobody back when it is accepted while they are being removed",
      async () => {
        for (let round = 0; round < 8; round += 1) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(joinedBeside(round % 2 === 0)).resolves.toBe(0);
        }
      },
      LATE
    );

    it(
      "is the only one accepted, whatever was made or taken back while its page was open",
      async () => {
        const email = address();
        const older = await invited(email);
        const flow = await proved(email);
        const first = await signIn.invite(flow);
        expect(first.info).toMatchObject({ role: "member" });
        // Another one, with more than the page said.
        const newer = await admin.createInvite(
          FIXTURE.owner,
          { email, role: "admin" },
          Date.now() + 1000
        );
        count += 1;
        const name = `Pessoa Ficticia ${count}`;
        const nobody = async (): Promise<void> => {
          const { rowCount } = await pool.query(
            "SELECT 1 FROM people WHERE name = $1",
            [name]
          );
          expect(rowCount).toBe(0);
          await expect(openInvites(email)).resolves.toBeGreaterThan(0);
        };
        const second = await signIn.invite(flow);
        expect(second.info).toMatchObject({ role: "admin" });
        // The same page again and again, one that says nothing of its invite,
        // and a name that wouldn't do: the invite comes first.
        for (const [said, shown] of [
          [name, first.shown],
          [name, first.shown],
          [name, undefined],
          ["", first.shown],
        ] as const) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(say(flow, said, shown)).resolves.toStrictEqual({
            changed: second,
          });
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await nobody();
        }
        // The one they were shown is taken back, and the older one is left.
        await admin.revokeInvite(FIXTURE.owner, newer.id);
        await expect(say(flow, name, second.shown)).resolves.toStrictEqual({
          changed: first,
        });
        await nobody();
        await expect(say(flow, "", first.shown)).resolves.toHaveProperty(
          "error"
        );
        await expect(say(flow, name, first.shown)).resolves.toMatchObject({
          invite: { id: older.id },
          person: { name, role: "member" },
        });
      },
      LATE
    );

    it(
      "is known only by the request it was shown to",
      async () => {
        const email = address();
        const { id } = await invited(email);
        const [mine_, theirs] = [await proved(email), await proved(email)];
        const { shown } = await signIn.invite(mine_);
        const other_ = await signIn.invite(theirs);
        expect(other_.shown).not.toBe(shown);
        expect([shown, other_.shown]).not.toContain(id);
        count += 1;
        const name = `Pessoa Ficticia ${count}`;
        await expect(say(theirs, name, shown)).resolves.toStrictEqual({
          changed: other_,
        });
        // With none left there is nothing to show.
        await admin.revokeInvite(FIXTURE.owner, id);
        await expect(say(theirs, name, other_.shown)).resolves.toHaveProperty(
          "error"
        );
      },
      LATE
    );

    it(
      "opens nothing once it is taken back",
      async () => {
        const email = address();
        const { id } = await invited(email);
        const flow = await ask(email);
        const code = lastCode(email);
        await admin.revokeInvite(FIXTURE.owner, id);
        await expect(signIn.use(flow, code, "x")).resolves.toMatchObject({
          status: "wrong",
        });
        const { rows } = await pool.query(
          "SELECT email FROM invites WHERE hash = $1",
          [id]
        );
        expect(rows).toStrictEqual([{ email: null }]);
      },
      LATE
    );
  });

  // Whose subscription answers whom is docs/adr/0012. Here, that an address and
  // a subscription of one person each follow their own rule in the same change.
  describe("someone with an address and a subscription", () => {
    it(
      "keeps signing in once demoted, and lends the subscription no more",
      async () => {
        const { email, person } = await resident();
        await admin.setBaseRole(FIXTURE.owner, person.id, "admin");
        const account = await lends(person);
        const { known } = await browserOf(email, person);
        await admin.setBaseRole(FIXTURE.owner, person.id, "member");
        await expect(lentTo(account)).resolves.toBe("owner");
        await expect(countsApart(email, known)).resolves.toBeTruthy();
        const back = await browserOf(email, person);
        expect(back.device).not.toBe("");
      },
      LATE
    );

    it(
      "keeps both to themselves while suspended, and signs in again after",
      async () => {
        const { email, person } = await resident();
        const account = await lends(person);
        const { known } = await browserOf(email, person);
        await admin.suspendPerson(FIXTURE.owner, person.id);
        await expect(lentTo(account)).resolves.toBe("owner");
        await expect(invited(email)).rejects.toMatchObject({
          code: "email-taken",
        });
        await admin.reactivatePerson(FIXTURE.owner, person.id);
        await expect(countsApart(email, known)).resolves.toBeFalsy();
        await browserOf(email, person);
        await expect(lentTo(account)).resolves.toBe("owner");
      },
      LATE
    );

    it.each([
      ["is removed", false],
      ["leaves", true],
    ])(
      "who %s loses both, and an invite to that address brings neither back",
      async (_how, leaves) => {
        const { email, person } = await resident();
        const account = await lends(person);
        const id = await besides(email);
        const effects = await (leaves
          ? admin.leave(person.id)
          : admin.removePerson(FIXTURE.owner, person.id));
        // The server signs out of one, and the pages drop the other.
        expect(effects).toMatchObject({
          accounts: [{ id: account, provider: "anthropic" }],
          invitesRevoked: [id],
        });
        await expect(lentTo(account)).resolves.toBeUndefined();
        await ask(email);
        expect(mailsTo(email)).toHaveLength(0);

        await invited(email);
        const flow = await ask(email, Date.now() + 1000);
        const used = await signIn.use(flow, lastCode(email), "x");
        count += 1;
        const joined = await sayNow(
          used.status === "join" ? used.flow : undefined,
          `Pessoa Ficticia ${count}`
        );
        const now = "person" in joined ? joined.person.id : person.id;
        expect(now).not.toBe(person.id);
        const { rowCount } = await pool.query(
          "SELECT 1 FROM ai_accounts WHERE owner = ANY($1)",
          [[person.id, now]]
        );
        expect(rowCount).toBe(0);
      },
      LATE
    );
  });

  describe("an invite that no longer lets anyone in", () => {
    // What each does to the invite's row, with the address still on it.
    it.each([
      ["is over", "expires_at = 1"],
      ["was used", "used_at = 1, used_by = 'person-owner'"],
      ["was taken back", "revoked_at = 1"],
      ["came from someone who may not invite", "created_by = 'person-member'"],
    ])(
      "sends no code and opens nothing when it %s",
      async (_why, change) => {
        const email = address();
        const { id } = await invited(email);
        const flow = await ask(email);
        const code = lastCode(email);
        expect(code).not.toBe("");
        await pool.query(`UPDATE invites SET ${change} WHERE hash = $1`, [id]);
        await expect(signIn.use(flow, code, "x")).resolves.toMatchObject({
          status: "wrong",
        });
        await ask(email, Date.now() + 1000);
        expect(mailsTo(email)).toHaveLength(1);
      },
      LATE
    );
  });

  describe("one's own address", () => {
    it(
      "counts only once proved, on the device that asked",
      async () => {
        const { person } = await newcomer();
        const email = address();
        await mine.ask(confirming(person, email));
        await emptied();
        const code = lastCode(email);
        await ask(email);
        // Not theirs yet: no sign-in code goes there.
        expect(mailsTo(email)).toHaveLength(1);
        const elsewhere = confirming(person, email, "d_other");
        await expect(mine.confirm(elsewhere, code)).resolves.toStrictEqual({
          status: "gone",
        });
        await expect(
          mine.confirm(confirming(person, email), other(code))
        ).resolves.toStrictEqual({ left: 4, status: "wrong" });
        await expect(
          mine.confirm(confirming(person, email), code)
        ).resolves.toMatchObject({ email, status: "done" });
        await expect(
          mine.read(confirming(person, email))
        ).resolves.toMatchObject({ email });
      },
      LATE
    );

    it(
      "can't be someone else's, which only a reader of that mailbox learns",
      async () => {
        const { email, person } = await resident();
        const { person: second } = await newcomer();
        const asked = await mine.ask(confirming(second, email.toUpperCase()));
        expect(asked).toMatchObject({ email });
        await emptied();
        await expect(
          mine.confirm(confirming(second, email), lastCode(email))
        ).resolves.toStrictEqual({ status: "taken" });
        const { rows } = await pool.query(
          "SELECT person_id FROM person_emails WHERE email = $1",
          [email]
        );
        expect(rows).toStrictEqual([{ person_id: person.id }]);
      },
      LATE
    );

    it(
      "tells the address it replaces, which opens nothing from then on",
      async () => {
        const { email: before, person } = await resident();
        const flow = await ask(before);
        const code = lastCode(before);
        const after = address();
        await mine.ask(confirming(person, after));
        await emptied();
        await mine.confirm(confirming(person, after), lastCode(after));
        await emptied();
        const notice = mailsTo(before).at(-1);
        expect(notice?.subject).toMatch(/no longer|changed/iu);
        expect(notice?.text).not.toContain(after);
        await expect(signIn.use(flow, code, "x")).resolves.toMatchObject({
          status: "wrong",
        });
        const { rows } = await pool.query<{ detail: unknown }>(
          "SELECT detail FROM activity WHERE kind = 'person.email' AND target = $1",
          [person.id]
        );
        expect(rows).toHaveLength(2);
        expect(JSON.stringify(rows)).not.toMatch(/example/u);
      },
      LATE
    );

    it(
      "keeps its date when confirmed again, so no other device hears of a change",
      async () => {
        const { person } = await newcomer();
        const start = Date.now();
        const [email, next] = [address(), address()];
        const dates = [];
        for (const [at, to] of [email, email, next].entries()) {
          const now = start + at * 2 * MINUTE;
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await mine.ask(confirming(person, to), now);
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await emptied();
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const done = await mine.confirm(
            confirming(person, to),
            lastCode(to),
            now
          );
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const read = await mine.read(confirming(person, to, "d_other"), now);
          dates.push([
            "confirmedAt" in done && done.confirmedAt,
            read.confirmedAt,
          ]);
        }
        const changed = start + 4 * MINUTE;
        expect(dates).toStrictEqual([
          [start, start],
          [start, start],
          [changed, changed],
        ]);
      },
      LATE
    );

    it(
      "is free again once its person is removed",
      async () => {
        const { email, person } = await resident();
        await admin.removePerson(FIXTURE.owner, person.id);
        await expect(invited(email)).resolves.toHaveProperty("code");
      },
      LATE
    );
  });

  describe("how often", () => {
    it(
      "stops one network at an address, and leaves other networks and the person's own browser free",
      async () => {
        const { email, person } = await resident();
        const { known } = await browserOf(email, person);
        const stranger = network();
        const now = Date.now();
        const statuses = [];
        for (let n = 0; n < 7; n += 1) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const asked = await signIn.ask(
            request(email, stranger),
            undefined,
            now + n
          );
          statuses.push(asked.status);
        }
        expect(statuses).toStrictEqual([
          ...Array.from({ length: 5 }, () => "sent"),
          "limited",
          "limited",
        ]);
        await expect(
          signIn.ask(request(email), undefined, now)
        ).resolves.toMatchObject({ status: "sent" });
        await expect(
          signIn.ask(request(email, { ...stranger, known }), undefined, now)
        ).resolves.toMatchObject({ status: "sent" });
        // An hour later the same network may ask again.
        await expect(
          signIn.ask(
            request(email, stranger),
            undefined,
            now + 60 * MINUTE + 10
          )
        ).resolves.toMatchObject({ status: "sent" });
        await emptied();
      },
      LATE
    );

    it(
      "keeps a known browser open with the address's own limit spent by many networks, up to forty codes a day whatever the browsers",
      async () => {
        const { email, person } = await resident();
        const browsers = [
          await browserOf(email, person),
          await browserOf(email, person),
        ];
        await pool.query("DELETE FROM email_limits");
        const start = Date.now();
        const strangers = Array.from({ length: 32 }, network);
        await expect(sentAt(start, email, strangers)).resolves.toBe(30);
        const sent = [];
        for (let quarter = 0; quarter < 3; quarter += 1) {
          const now = start + quarter * 16 * MINUTE;
          for (const { known } of browsers) {
            const same = Array.from({ length: 11 }, () => ({
              ...network(),
              known,
            }));
            // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
            sent.push(await sentAt(now, email, same));
          }
        }
        expect(sent).toStrictEqual([10, 10, 10, 10, 0, 0]);
        await emptied();
      },
      LATE
    );

    it(
      "counts known browsers as strangers once their day is spent, up to a hundred codes a day in all",
      async () => {
        const { email, person } = await resident();
        const { known: left } = await browserOf(email, person);
        const { known } = await browserOf(email, person);
        await pool.query("DELETE FROM email_limits");
        const start = Date.now();
        // One that signed out goes on asking, as much as one browser may.
        const spent = [];
        for (let quarter = 0; quarter < 4; quarter += 1) {
          const now = start + quarter * 16 * MINUTE;
          const same = Array.from({ length: 10 }, () => ({
            ...network(),
            known: left,
          }));
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          spent.push(await sentAt(now, email, same));
        }
        expect(spent).toStrictEqual([10, 10, 10, 10]);
        const second = start + 64 * MINUTE;
        const here = { ...network(), known };
        await expect(sentAt(second, email, [here])).resolves.toBe(1);
        const later = [];
        for (const now of [second, second + 61 * MINUTE]) {
          const strangers = Array.from({ length: 32 }, network);
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          later.push(await sentAt(now, email, strangers));
        }
        expect(later).toStrictEqual([29, 30]);
        // The day's hundred went. The known browsers' day is over first.
        await expect(
          signIn.ask(request(email, here), undefined, second + 122 * MINUTE)
        ).resolves.toStrictEqual({ retryAt: start + DAY, status: "limited" });
        await emptied();
      },
      LATE
    );

    it(
      "knows a browser until another device disconnects it, or its person is suspended or removed",
      async () => {
        const { email, person } = await resident();
        const devices = new PostgresDevices(pool);
        const [first, second] = [
          await browserOf(email, person),
          await browserOf(email, person),
        ];
        // Signing itself out is no reason to doubt it.
        await devices.remove(person.id, first.device, Date.now(), first.device);
        await expect(countsApart(email, first.known)).resolves.toBeTruthy();
        await devices.remove(person.id, second.device, Date.now(), "d_other");
        await expect(countsApart(email, second.known)).resolves.toBeFalsy();
        // Coming in again, it holds a new secret, and the old one counts no more.
        const third = await browserOf(email, person, first.known);
        await expect(countsApart(email, first.known)).resolves.toBeFalsy();
        await expect(countsApart(email, third.known)).resolves.toBeTruthy();
        await admin.suspendPerson(FIXTURE.owner, person.id);
        await admin.reactivatePerson(FIXTURE.owner, person.id);
        await expect(countsApart(email, third.known)).resolves.toBeFalsy();
        const fourth = await browserOf(email, person);
        await admin.removePerson(FIXTURE.owner, person.id);
        const { rowCount } = await pool.query(
          "SELECT 1 FROM known_browsers WHERE person_id = $1",
          [person.id]
        );
        expect(rowCount).toBe(0);
        const again = await resident(email);
        await expect(countsApart(email, fourth.known)).resolves.toBeFalsy();
        expect(again.person.id).not.toBe(person.id);
      },
      LATE
    );

    it(
      "remembers no browser whose device is already gone",
      async () => {
        const { email, person } = await resident();
        const { device, key } = await browserOf(email, person);
        await new PostgresDevices(pool).remove(person.id, device);
        const late = await signIn.remember(key, undefined);
        await expect(countsApart(email, late)).resolves.toBeFalsy();
      },
      LATE
    );

    it(
      "remembers no browser of someone removed, before or beside",
      async () => {
        const rowsOf = async (person: Person): Promise<number | null> => {
          const { rowCount } = await pool.query(
            "SELECT 1 FROM known_browsers WHERE person_id = $1",
            [person.id]
          );
          return rowCount;
        };
        const before = await resident();
        const { key } = await browserOf(before.email, before.person);
        await admin.removePerson(FIXTURE.owner, before.person.id);
        await signIn.remember(key, undefined);
        await expect(rowsOf(before.person)).resolves.toBe(0);
        // A removal that comes while the browser is being written waits for it.
        const beside = await newcomer();
        const c = await pool.connect();
        let removed = false;
        try {
          await c.query("BEGIN");
          await rememberBrowser(c, {
            before: undefined,
            key: beside.key,
            now: Date.now(),
            secret: randomUUID(),
          });
          const removing = (async () => {
            await admin.removePerson(FIXTURE.owner, beside.person.id);
            removed = true;
          })();
          await waitFor("the removal waiting, or done", async () => {
            const { rowCount } = await pool.query(
              "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()"
            );
            return removed || rowCount === 1;
          });
          await c.query("COMMIT");
          await removing;
        } finally {
          c.release();
        }
        await expect(rowsOf(beside.person)).resolves.toBe(0);
      },
      LATE
    );

    it(
      "knows a browser only by a secret this server gave it, for its person's own address",
      async () => {
        const [one, two] = [await resident(), await resident()];
        const { known } = await browserOf(one.email, one.person);
        await expect(countsApart(one.email, known)).resolves.toBeTruthy();
        await expect(countsApart(two.email, known)).resolves.toBeFalsy();
        const made = randomBytes(32).toString("base64url");
        for (const forged of [made, hashSecret(known), ""]) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await expect(countsApart(one.email, forged)).resolves.toBeFalsy();
        }
      },
      LATE
    );

    it(
      "stops one network for the day, and an address for the day whatever the networks",
      async () => {
        const start = Date.now();
        const [one, any] = [address(), address()];
        const same = network();
        const sent = [];
        for (let hour = 0; hour < 3; hour += 1) {
          const now = start + hour * 61 * MINUTE;
          const others = Array.from({ length: 30 }, network);
          sent.push([
            // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
            await sentAt(
              now,
              one,
              Array.from({ length: 5 }, () => same)
            ),
            // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
            await sentAt(now, any, others),
          ]);
        }
        expect(sent).toStrictEqual([
          [5, 30],
          [5, 30],
          [0, 0],
        ]);
        await emptied();
      },
      LATE
    );

    it(
      "lets no number of made-up addresses stop anyone, and stops what goes out past three thousand an hour, unsaid",
      async () => {
        const residents = [await resident(), await resident()];
        await pool.query("DELETE FROM email_limits");
        await signIn.ask(request(address()), undefined);
        await emptied();
        // Nothing went, so nothing but the asking itself was counted.
        const asking = await pool.query("SELECT key FROM email_limits");
        await ask(residents[0]?.email ?? "");
        const { rows } = await pool.query<{ key: string }>(
          "SELECT key FROM email_limits WHERE key <> ALL($1)",
          [asking.rows.map(({ key }: { key: string }) => key)]
        );
        // The five of the asking, and the message that went.
        expect(rows).toHaveLength(6);
        await pool.query("UPDATE email_limits SET n = 3000");
        const { email } = residents[1] ?? { email: "" };
        const answers = [];
        const now = Date.now();
        for (const asked of [email, address()]) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const said = await signIn.ask(request(asked), undefined, now);
          answers.push({ ...said, email: "", flow: "" });
        }
        await emptied();
        expect(answers[1]).toStrictEqual(answers[0]);
        expect(answers[0]).toMatchObject({ status: "sent" });
        expect(mailsTo(email)).toHaveLength(0);
        expect(log).toStrictEqual(["[email] not sent, too many this hour"]);
        log = [];
        await pool.query("DELETE FROM email_limits");
      },
      LATE
    );

    it(
      "limits one network over many addresses, and one person's confirmations",
      async () => {
        const stranger = network();
        const now = Date.now();
        const asked = [];
        for (let n = 0; n < 41; n += 1) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          const { status } = await signIn.ask(
            request(address(), stranger),
            undefined,
            now
          );
          asked.push(status);
        }
        expect(asked.indexOf("limited")).toBe(40);
        const { person } = await newcomer();
        const confirms = [];
        for (let n = 0; n < 6; n += 1) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          confirms.push(await mine.ask(confirming(person, address())));
        }
        expect(confirms.map((c) => "retryAt" in c)).toStrictEqual([
          ...Array.from({ length: 5 }, () => false),
          true,
        ]);
        await emptied();
      },
      LATE
    );
  });

  describe("what is kept", () => {
    it(
      "has no code to read in the database, waiting or not",
      async () => {
        const { email } = await resident();
        failure = new Error("no server");
        const asked = await signIn.ask(request(email), undefined);
        await waitFor("a failed send", () => log.length > 0);
        failure = undefined;
        if (asked.status !== "sent") {
          throw new Error(asked.status);
        }
        const { rows: codes } = await pool.query(
          "SELECT * FROM email_codes WHERE id = $1",
          [hashSecret(asked.flow)]
        );
        const { rows: waiting } = await pool.query<{
          id: string;
          sealed: string;
        }>("SELECT * FROM email_outbox WHERE email = $1", [email]);
        const [message] = waiting;
        if (!message) {
          throw new Error("no message waits");
        }
        const said = secrets.sealer.open([message.id], message.sealed) ?? "";
        const code = /"code":"(?<code>\d{6})"/u.exec(said)?.groups?.code ?? "";
        expect(code).toMatch(/^\d{6}$/u);
        const kept = JSON.stringify([codes, waiting]);
        const { rows: counted } = await pool.query(
          "SELECT * FROM email_limits"
        );
        expect(counted.length).toBeGreaterThan(0);
        expect(JSON.stringify(counted)).not.toMatch(/example|\d+\.\d+\.\d+/u);
        expect(kept).not.toContain(code);
        expect(kept).not.toContain(asked.flow);
        // Six digits behind a plain hash would be read from a dump in a moment.
        for (const plain of [code, `${hashSecret(asked.flow)}${code}`]) {
          expect(kept).not.toContain(hashSecret(plain));
        }
        expect(log.join("\n")).not.toContain(email);
        log = [];
        await pool.query("UPDATE email_outbox SET next_at = 0");
        outbox.kick();
        await emptied();
        expect(lastCode(email)).toBe(code);
      },
      LATE
    );

    it(
      "tries a message a few times, gives up on a final answer, and forgets it either way",
      async () => {
        const { email } = await resident();
        failure = new Error("down");
        await signIn.ask(request(email), undefined);
        for (let n = 1; n <= 5; n += 1) {
          // oxlint-disable-next-line eslint/no-await-in-loop, eslint/no-loop-func -- one after the other
          await waitFor(`try ${n}`, () => log.length === n);
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await pool.query("UPDATE email_outbox SET next_at = 0");
          outbox.kick();
        }
        await emptied();
        expect(log).toHaveLength(5);
        expect(log.at(-1)).toMatch(/given up/u);
        log = [];
        failure = new MailRefusedError("refused", { cause: 550 });
        await signIn.ask(request(email), undefined);
        await emptied();
        expect(log).toStrictEqual(["[email] not sent, given up: 550"]);
        failure = undefined;
        log = [];
        expect(mailsTo(email)).toHaveLength(0);
      },
      LATE
    );

    it(
      "tells who confirms their own address that the code could not go, and nobody at the door",
      async () => {
        const { person } = await newcomer();
        const { email: known } = await resident();
        const email = address();
        const me = confirming(person, email);
        log = [];
        told = [];
        failure = new Error("sign-in refused");
        await mine.ask(me);
        await waitFor("a failed send", () => told.length === 1);
        expect(told).toStrictEqual([person.id]);
        await expect(mine.read(me)).resolves.toMatchObject({
          pending: { email, unsent: true },
        });
        // It went the second time.
        failure = undefined;
        await pool.query("UPDATE email_outbox SET next_at = 0");
        outbox.kick();
        await waitFor("the page told", () => told.length === 2);
        await expect(mine.read(me)).resolves.toMatchObject({
          pending: { email, unsent: false },
        });
        // A final answer stays, and a sign-in says nothing of its own.
        const later = Date.now() + MINUTE;
        failure = new MailRefusedError("refused", { cause: 550 });
        await mine.ask(me, later);
        const flow = await ask(known);
        await emptied();
        failure = undefined;
        await expect(mine.read(me, later)).resolves.toMatchObject({
          pending: { unsent: true },
        });
        expect(told).toHaveLength(3);
        const shown = await signIn.flow(flow);
        expect(Object.keys(shown ?? {}).toSorted()).toStrictEqual([
          "email",
          "expiresAt",
          "lang",
          "proven",
          "resendAt",
        ]);
        const { rows } = await pool.query(
          "SELECT 1 FROM email_codes WHERE purpose = 'sign-in' AND unsent"
        );
        expect(rows).toHaveLength(0);
        log = [];
      },
      LATE
    );

    it.each([
      ["went, when the one before it is refused after that", false],
      ["could not go, when the one before it goes after that", true],
    ])(
      "still says that the last code asked for %s",
      async (_what, unsent) => {
        const { person } = await newcomer();
        const [first, second] = [address(), address()];
        const refused = unsent ? second : first;
        const gate = new Gate();
        const handed: string[] = [];
        const pages: string[] = [];
        // The mail server takes its time with the first message only.
        const slow = new EmailOutbox(pool, {
          mailer: {
            close: () => {
              count += 1;
            },
            send: async ({ to }) => {
              handed.push(to);
              if (to === first) {
                await gate.passed();
              }
              if (to === refused) {
                throw new MailRefusedError("refused", { cause: 550 });
              }
            },
          },
          secrets,
          told: (personId) => {
            pages.push(personId);
          },
          write: emailText,
        });
        const settings = new PostgresMyEmail(pool, {
          kick: () => {
            slow.kick();
          },
          secrets,
        });
        // Both at the same time by the clock: it isn't what tells them apart.
        const now = Date.now();
        const read = async () =>
          await settings.read(confirming(person, second), now);
        const says = { pending: { email: second, unsent } };
        try {
          await settings.ask(confirming(person, first), now);
          await waitFor("the first on its way", () => handed.length === 1);
          await settings.ask(confirming(person, second), now);
          await waitFor("the second's end", queueEmpty);
          expect(handed).toStrictEqual([first, second]);
          await expect(read()).resolves.toMatchObject(says);
        } finally {
          gate.open();
          // Back once the first ended too, with nothing left to write.
          await slow.stop();
        }
        await expect(read()).resolves.toMatchObject(says);
        expect(pages).toStrictEqual(unsent ? [person.id] : []);
      },
      LATE
    );

    it(
      "says since when the asking device is signed in",
      async () => {
        const { email, person } = await resident();
        const { device } = await browserOf(email, person);
        const { rows } = await pool.query<{ created_at: string }>(
          "SELECT created_at FROM person_keys WHERE person_id = $1 ORDER BY created_at DESC LIMIT 1",
          [person.id]
        );
        await expect(
          mine.read({ device, personId: person.id })
        ).resolves.toMatchObject({ signedInAt: Number(rows[0]?.created_at) });
        await expect(
          mine.read({ device: "", personId: person.id })
        ).resolves.not.toHaveProperty("signedInAt");
      },
      LATE
    );

    it(
      "sends no code that is already over",
      async () => {
        const { email } = await resident();

        const quiet = quietly();
        await quiet.ask(request(email), undefined, Date.now() - 11 * MINUTE);
        await quiet.ask(request(address()), undefined);
        // The queue is empty of what may still go, and that one never went.
        await emptied();
        expect(mailsTo(email)).toHaveLength(0);
      },
      LATE
    );

    it(
      "sends each message once, with two servers at the queue",
      async () => {
        const residents = [];
        for (let n = 0; n < 12; n += 1) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          residents.push(await resident());
        }
        const now = Date.now();
        const quiet = quietly();
        for (const { email } of residents) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
          await quiet.ask(request(email), undefined, now);
        }
        const second = sender();
        for (let n = 0; n < 4; n += 1) {
          outbox.kick();
          second.kick();
        }
        await emptied();
        expect(
          residents.map(({ email }) => mailsTo(email).length)
        ).toStrictEqual(residents.map(() => 1));
        await second.stop();
      },
      LATE
    );

    it(
      "sweeps what is over",
      async () => {
        const now = Date.now();
        const email = address();
        await signIn.ask(request(email), undefined, now - 2 * DAY);
        await emptied();
        const old = async (): Promise<number> => {
          const { rows } = await pool.query<{ n: number }>(
            `SELECT (SELECT count(*) FROM email_codes WHERE expires_at <= $1)::int
                  + (SELECT count(*) FROM email_limits WHERE since <= $1 - $2::bigint)::int AS n`,
            [now, DAY]
          );
          return rows[0]?.n ?? -1;
        };
        await expect(old()).resolves.toBeGreaterThan(0);
        outbox.start();
        await waitFor("the sweep", async () => (await old()) === 0);
      },
      LATE
    );

    // The last one: a restored copy keeps no key, invite or address.
    it(
      "is gone from a restored copy, addresses too",
      async () => {
        const { email } = await resident();
        const flow = await ask(email);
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
        await expect(
          signIn.use(flow, lastCode(email), "x")
        ).resolves.toStrictEqual({ status: "gone" });
        const { rows } = await pool.query(
          `SELECT (SELECT count(*) FROM person_emails)::int AS emails,
                  (SELECT count(*) FROM email_codes)::int AS codes,
                  (SELECT count(*) FROM email_outbox)::int AS waiting`
        );
        expect(rows).toStrictEqual([{ codes: 0, emails: 0, waiting: 0 }]);
      },
      LATE
    );
  });
});
