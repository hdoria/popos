// The email that takes an invite to whoever it is for (docs/adr/0013), against
// a real PostgreSQL: when one goes, what it says, how often, and what whoever
// made the invite reads of it. They start PostgreSQL in Docker, so they run only
// with POSTGRES_PROOF=1.
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Mail } from "../src/core/mail/mailer";
import { MailRefusedError } from "../src/core/mail/mailer";
import { PostgresAdministration } from "../src/core/postgres/administration";
import { EmailOutbox } from "../src/core/postgres/email-outbox";
import { emailSecrets } from "../src/core/postgres/email-secrets";
import type { EmailSecrets } from "../src/core/postgres/email-secrets";
import { EmailSignIn } from "../src/core/postgres/email-sign-in";
import { queueInviteEmail } from "../src/core/postgres/invite-email";
import { PostgresPeople } from "../src/core/postgres/people";
import { emailWriter } from "../src/server/sign-in-email";
import type { InviteMail } from "../src/shared/administration";
import { setLang } from "../src/shared/lang";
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
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const LATE = 60_000;
const SITE = "https://popos.example.com";

let root = "";
let pool: Pool;
let secrets: EmailSecrets;
let people: PostgresPeople;
let admin: PostgresAdministration;
let outbox: EmailOutbox;
let mails: Mail[] = [];
let failure: Error | undefined;
// The mail server takes the message, and its answer never comes.
let lost = false;
let log: string[] = [];
// How many times the pages were told to read the invites again.
let told = 0;
// What the mail server is handed waits here, once a test holds it.
let held: Promise<void> | undefined;
let count = 0;

const address = (): string => `convite-${randomUUID().slice(0, 8)}@example.com`;
const mailsTo = (email: string): Mail[] =>
  mails.filter(({ to }) => to === email);

const invite = async (email: string, now?: number) =>
  await admin.createInvite(FIXTURE.owner, { email, role: "member" }, now);
type Made = Awaited<ReturnType<typeof invite>>;

// Someone else who may invite.
async function colleague(): Promise<string> {
  const { code } = await admin.createInvite(FIXTURE.owner, { role: "admin" });
  const joined = await people.join(code, `Colega ${randomUUID().slice(0, 8)}`);
  if ("error" in joined) {
    throw new Error(joined.error);
  }
  return joined.person.id;
}

// The queue of a server that starts now, over the same database.
const another = (write: ReturnType<typeof emailWriter>): EmailOutbox =>
  new EmailOutbox(pool, {
    invited: () => {
      told += 1;
    },
    log: (line) => {
      log.push(line);
    },
    mailer: {
      close: () => {
        count += 1;
      },
      send: async (mail) => {
        await Promise.resolve();
        mails.push(mail);
      },
    },
    secrets,
    write,
  });

const queued = async (): Promise<number> => {
  const { rowCount } = await pool.query("SELECT 1 FROM email_outbox");
  return rowCount ?? 0;
};

// Sends all there is, also what a test's own clock put later.
async function emptied(): Promise<void> {
  await pool.query("UPDATE email_outbox SET next_at = 0 WHERE attempts = 0");
  outbox.kick();
  await waitFor("an empty queue", async () => (await queued()) === 0);
}

// What the list of invites says became of this one's email.
async function mailOf(
  id: string,
  now?: number
): Promise<InviteMail | undefined> {
  const list = await admin.invites(FIXTURE.owner, now);
  const row = list.find((pending) => pending.id === id);
  if (!row) {
    throw new Error("The invite is not on the list");
  }
  return row.mail;
}

describe.skipIf(!PROOF)("an invite sent by email", () => {
  beforeAll(async () => {
    root = path.join(mkdtempSync(path.join(tmpdir(), "pg-invite-")), "proof");
    mkdirSync(root);
    await prepareProof(root);
    const [installation] = loadProof(root);
    if (!installation) {
      throw new Error("no installation to test on");
    }
    pool = await startInstallation(installation);
    secrets = emailSecrets(randomBytes(32), installation.identity.id);
    people = new PostgresPeople(pool);
    admin = new PostgresAdministration(pool, {
      queue: async (c, p) => await queueInviteEmail(c, secrets, p),
    });
    outbox = new EmailOutbox(pool, {
      invited: () => {
        told += 1;
      },
      log: (line) => {
        log.push(line);
      },
      mailer: {
        close: () => {
          mails = [];
        },
        send: async (mail) => {
          await held;
          if (failure) {
            throw failure;
          }
          mails.push(mail);
          if (lost) {
            throw Object.assign(new Error("closed"), { code: "ECONNECTION" });
          }
        },
      },
      secrets,
      write: emailWriter(SITE),
    });
  }, 300_000);

  beforeEach(async () => {
    await pool.query("DELETE FROM email_outbox");
    await pool.query("DELETE FROM email_limits");
    await pool.query(
      "UPDATE invites SET revoked_at = 1, email = NULL WHERE used_at IS NULL AND revoked_at IS NULL"
    );
    mails = [];
    failure = undefined;
    lost = false;
    held = undefined;
    log = [];
    told = 0;
    setLang("pt");
  });

  afterAll(async () => {
    await outbox.stop();
    await pool.end();
    if (existsSync(path.join(root, "proof.json"))) {
      await cleanProof(root);
    }
    discardRevocations(defaultRevocations(root));
  }, 120_000);

  it(
    "goes once, in the installation's language, with where to go and no secret, and the list follows it",
    async () => {
      const email = address();
      const made = await admin.createInvite(FIXTURE.owner, {
        about: "Compras",
        email: email.toUpperCase(),
        name: "Lia Prado",
        role: "admin",
      });
      expect(made.mail).toBe("waiting");
      await expect(mailOf(made.id)).resolves.toBe("waiting");
      await emptied();
      const [mail, ...more] = mailsTo(email);
      expect(more).toHaveLength(0);
      expect(mail?.subject).toMatch(/^Seu convite para o /u);
      expect(mail?.text.split("\n")).toContain(SITE);
      // Neither the link's code nor its id, nor anything anyone typed.
      const said = `${mail?.subject}${mail?.text}`;
      for (const word of [made.code, made.id, "Lia", "Compras", "Admin"]) {
        expect(said).not.toContain(word);
      }
      await waitFor("the pages to be told", () => told === 1);
      await expect(mailOf(made.id)).resolves.toBe("sent");
      outbox.kick();
      expect(mailsTo(email)).toHaveLength(1);
    },
    LATE
  );

  it(
    "asks for no email without an address, nor on a server that sends none",
    async () => {
      const bare = await admin.createInvite(FIXTURE.owner, { role: "member" });
      const silent = new PostgresAdministration(pool);
      const made = await silent.createInvite(FIXTURE.owner, {
        email: address(),
        role: "member",
      });
      expect([bare.mail, made.mail]).toStrictEqual([undefined, undefined]);
      await expect(queued()).resolves.toBe(0);
      await expect(mailOf(bare.id)).resolves.toBeUndefined();
      await expect(mailOf(made.id)).resolves.toBeUndefined();
      const list = await admin.invites(FIXTURE.owner);
      expect(list.some((row) => "mail" in row)).toBeFalsy();
    },
    LATE
  );

  it(
    "lets whoever reads it come in with a code of their own",
    async () => {
      const email = address();
      await invite(email);
      await emptied();
      const signIn = new EmailSignIn(pool, {
        kick: () => {
          outbox.kick();
        },
        people,
        secrets,
      });
      const asked = await signIn.ask(
        { device: "Chrome", email, ip: "198.51.7.1", lang: "pt" },
        undefined
      );
      if (asked.status !== "sent") {
        throw new Error(asked.status);
      }
      await emptied();
      const code = /^\d{6}$/mu.exec(mailsTo(email).at(-1)?.text ?? "")?.[0];
      const used = await signIn.use(asked.flow, code ?? "", "Chrome");
      expect(used.status).toBe("join");
    },
    LATE
  );

  it(
    "never holds a code behind other invites, however slow the mail server is",
    async () => {
      const handed: { code: boolean; done: () => void }[] = [];
      const slow = new EmailOutbox(pool, {
        mailer: {
          close: () => {
            count += 1;
          },
          send: async ({ text }) => {
            const gate = new EventTarget();
            handed.push({
              code: /^\d{6}$/mu.test(text),
              done: () => {
                gate.dispatchEvent(new Event("open"));
              },
            });
            await once(gate, "open");
          },
        },
        secrets,
        write: emailWriter(SITE),
      });
      const signIn = new EmailSignIn(pool, {
        kick: () => {
          slow.kick();
        },
        people,
        secrets,
      });
      const emails = Array.from({ length: 8 }, address);
      for (const email of emails) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
        await invite(email);
      }
      const asks = async (email = ""): Promise<void> => {
        await signIn.ask(
          { device: "Chrome", email, ip: "198.51.7.3", lang: "pt" },
          undefined
        );
      };
      const codes = async (n: number): Promise<boolean[]> => {
        await waitFor(`message ${n}`, () => handed.length === n);
        return handed.map(({ code }) => code);
      };
      try {
        slow.kick();
        await expect(codes(3)).resolves.toStrictEqual([false, false, false]);
        await asks(emails[0]);
        await expect(codes(4)).resolves.toContain(true);
        // The place kept for codes is taken: the next one free is for this code.
        await asks(emails[1]);
        handed[0]?.done();
        await codes(5);
        expect(handed[4]?.code).toBeTruthy();
        // Both codes went, and invites take back only their share.
        handed[3]?.done();
        handed[4]?.done();
        await codes(6);
        expect(handed[5]?.code).toBeFalsy();
        slow.kick();
        await asks(emails[2]);
        await codes(7);
        expect(handed[6]?.code).toBeTruthy();
      } finally {
        await waitFor("an empty queue", async () => {
          for (const { done } of handed) {
            done();
          }
          slow.kick();
          return (await queued()) === 0;
        });
        await slow.stop();
      }
      expect(handed).toHaveLength(emails.length + 3);
    },
    LATE
  );

  it(
    "says so when the mail server refuses it, and another link sends it again",
    async () => {
      const email = address();
      failure = new MailRefusedError();
      const made = await invite(email);
      await emptied();
      await waitFor("the pages to be told", () => told === 1);
      await expect(mailOf(made.id)).resolves.toBe("failed");
      expect(log.join("\n")).toMatch(/^\[email\] not sent, given up:/u);
      expect(log.join("\n")).not.toContain(email);
      failure = undefined;
      const again = await admin.renewInvite(FIXTURE.owner, made.id);
      expect(again.mail).toBe("waiting");
      await emptied();
      expect(mailsTo(email)).toHaveLength(1);
      await expect(mailOf(again.id)).resolves.toBe("sent");
    },
    LATE
  );

  it(
    "still waits after a try that failed, and is given up with the last one",
    async () => {
      const email = address();
      failure = Object.assign(new Error("down"), { code: "ECONNREFUSED" });
      const { id } = await invite(email);
      outbox.kick();
      await waitFor("a try", () => log.length === 1);
      await waitFor("its next turn", async () => {
        const { rows } = await pool.query<{ attempts: number }>(
          "SELECT attempts FROM email_outbox WHERE next_at > $1 AND next_at < $2",
          [Date.now(), Date.now() + 20_000]
        );
        return rows[0]?.attempts === 1;
      });
      await expect(mailOf(id)).resolves.toBe("waiting");
      expect(told).toBe(0);
      await pool.query("UPDATE email_outbox SET attempts = 4, next_at = 0");
      outbox.kick();
      await waitFor("the pages to be told", () => told === 1);
      await expect(mailOf(id)).resolves.toBe("failed");
      expect(mails).toHaveLength(0);
    },
    LATE
  );

  // So the list can't say that it didn't go.
  it(
    "reads the same when it arrived and only the mail server's answer was lost",
    async () => {
      const email = address();
      lost = true;
      const { id } = await invite(email);
      await pool.query("UPDATE email_outbox SET attempts = 4");
      await emptied();
      await waitFor("the pages to be told", () => told === 1);
      expect(mailsTo(email)).toHaveLength(1);
      expect(log).toStrictEqual(["[email] not sent, given up: ECONNECTION"]);
      await expect(mailOf(id)).resolves.toBe("failed");
    },
    LATE
  );

  it.each([
    [
      "taken back",
      async (id: string): Promise<void> => {
        await admin.revokeInvite(FIXTURE.owner, id);
      },
    ],
    [
      "renewed",
      async (id: string): Promise<void> => {
        await new PostgresAdministration(pool).renewInvite(FIXTURE.owner, id);
      },
    ],
    [
      "past its week",
      async (id: string): Promise<void> => {
        await pool.query("UPDATE invites SET expires_at = 2 WHERE hash = $1", [
          id,
        ]);
      },
    ],
    [
      "that no longer lets anyone in",
      async (id: string): Promise<void> => {
        await pool.query("UPDATE invites SET access = $2 WHERE hash = $1", [
          id,
          {
            agents: [randomUUID()],
            channels: [],
            mode: "picked",
            sectors: [],
          },
        ]);
      },
    ],
    [
      "of a person who came in with its link",
      async (_id: string, code: string): Promise<void> => {
        count += 1;
        const joined = await people.join(code, `Pessoa Convidada ${count}`);
        expect(joined).toHaveProperty("key");
      },
    ],
    [
      "for an address someone here has by now",
      async (id: string): Promise<void> => {
        await pool.query(
          "INSERT INTO person_emails (person_id, email, confirmed_at) SELECT $1, email, 1 FROM invites WHERE hash = $2",
          [FIXTURE.owner, id]
        );
      },
    ],
  ])("never goes for an invite %s", async (_what, change) => {
    const email = address();
    const { code, id } = await invite(email);
    await change(id, code);
    await emptied();
    await pool.query("DELETE FROM person_emails WHERE email = $1", [email]);
    expect(mails).toHaveLength(0);
    // It spent nothing of what the mail server is given in an hour.
    expect(log).toStrictEqual([]);
  });

  it.each([
    [
      "is taken back",
      async (_email: string, { id }: Made): Promise<void> => {
        await admin.revokeInvite(FIXTURE.owner, id);
      },
    ],
    [
      "is renewed where nothing is emailed",
      async (_email: string, { id }: Made): Promise<void> => {
        await new PostgresAdministration(pool).renewInvite(FIXTURE.owner, id);
      },
    ],
    [
      "lets its person in, with the others for the same address",
      async (email: string, { code }: Made): Promise<void> => {
        await invite(email);
        await expect(queued()).resolves.toBe(3);
        const joined = await people.join(code, `Pessoa Convidada ${email}`);
        expect(joined).toHaveProperty("key");
      },
    ],
    [
      "loses who made it",
      async (email: string, { id }: Made): Promise<void> => {
        await admin.revokeInvite(FIXTURE.owner, id);
        const maker = await colleague();
        await admin.createInvite(maker, { email, role: "member" });
        await expect(queued()).resolves.toBe(2);
        await admin.removePerson(FIXTURE.owner, maker);
      },
    ],
  ])(
    "leaves no address waiting once its invite %s",
    async (_what, change) => {
      const email = address();
      const other = address();
      await invite(other);
      const made = await invite(email);
      await change(email, made);
      const { rows } = await pool.query<{ email: string }>(
        "SELECT email FROM email_outbox"
      );
      // Only the one still to go.
      expect(rows).toStrictEqual([{ email: other }]);
    },
    LATE
  );

  it(
    "doesn't go twice when the server stopped right after sending it",
    async () => {
      const email = address();
      const { id } = await invite(email);
      await pool.query("UPDATE invites SET emailed = true WHERE hash = $1", [
        id,
      ]);
      await emptied();
      expect(mails).toHaveLength(0);
      await expect(mailOf(id)).resolves.toBe("sent");
    },
    LATE
  );

  it(
    "goes while its invite is being taken back, or doesn't, and never brings it back",
    async () => {
      const email = address();
      const gate = new EventTarget();
      held = new Promise((resolve) => {
        gate.addEventListener(
          "open",
          () => {
            resolve();
          },
          { once: true }
        );
      });
      const { id } = await invite(email);
      outbox.kick();
      await waitFor("its turn", async () => {
        const { rows } = await pool.query<{ attempts: number }>(
          "SELECT attempts FROM email_outbox"
        );
        return rows[0]?.attempts === 1;
      });
      await admin.revokeInvite(FIXTURE.owner, id);
      gate.dispatchEvent(new Event("open"));
      await waitFor("an empty queue", async () => (await queued()) === 0);
      const list = await admin.invites(FIXTURE.owner);
      expect(list.map((row) => row.id)).not.toContain(id);
    },
    LATE
  );

  it(
    "reaches an address three times an hour and six a day, whoever invites it, and the invite is made all the same",
    async () => {
      const email = address();
      const start = Date.now();
      const said: (InviteMail | undefined)[] = [];
      for (const at of [0, 1, 2, 3, HOUR, HOUR, HOUR, 2 * HOUR, DAY + 1]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
        const made = await invite(email, start + at);
        said.push(made.mail);
        expect(made.code).not.toBe("");
      }
      expect(said).toStrictEqual([
        "waiting",
        "waiting",
        "waiting",
        "failed",
        "waiting",
        "waiting",
        "waiting",
        "failed",
        "waiting",
      ]);
      await expect(queued()).resolves.toBe(7);
      const list = await admin.invites(FIXTURE.owner, start);
      expect(list.filter((row) => row.mail === "failed")).toHaveLength(2);
    },
    LATE
  );

  it(
    "goes to thirty addresses an hour for each person who invites",
    async () => {
      const now = Date.now();
      const said: (InviteMail | undefined)[] = [];
      for (let n = 0; n < 31; n += 1) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
        const made = await invite(address(), now);
        said.push(made.mail);
      }
      expect(
        said.slice(0, 30).every((mail) => mail === "waiting")
      ).toBeTruthy();
      expect(said[30]).toBe("failed");
      // Insisting past it spends nothing of what an address hears from others.
      const email = address();
      for (let n = 0; n < 4; n += 1) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
        await expect(invite(email, now)).resolves.toMatchObject({
          mail: "failed",
        });
      }
      const maker = await colleague();
      const theirs = await admin.createInvite(
        maker,
        { email, role: "member" },
        now
      );
      expect(theirs.mail).toBe("waiting");
    },
    LATE
  );

  it(
    "goes to a hundred addresses a day for each person who invites",
    async () => {
      const now = Date.now();
      await invite(address(), now);
      await pool.query("UPDATE email_limits SET n = 99 WHERE key = $1", [
        secrets.mark("limit", "invites of today", FIXTURE.owner),
      ]);
      const hundredth = await invite(address(), now);
      const past = await invite(address(), now);
      expect([hundredth.mail, past.mail]).toStrictEqual(["waiting", "failed"]);
    },
    LATE
  );

  it(
    "counts with the codes in what the mail server is given in an hour, and says it didn't go",
    async () => {
      await invite(address());
      await emptied();
      expect(mails).toHaveLength(1);
      await pool.query("UPDATE email_limits SET n = 3000 WHERE key = $1", [
        secrets.mark("limit", "sent"),
      ]);
      const { id } = await invite(address());
      await emptied();
      expect(mails).toHaveLength(1);
      expect(log).toStrictEqual(["[email] not sent, too many this hour"]);
      await expect(mailOf(id)).resolves.toBe("failed");
    },
    LATE
  );

  it(
    "still goes after a night with the server off",
    async () => {
      const { id } = await invite(address(), Date.now() - DAY + HOUR);
      await emptied();
      expect(mails).toHaveLength(1);
      await expect(mailOf(id)).resolves.toBe("sent");
    },
    LATE
  );

  it(
    "is given up a day later, and the pages are told",
    async () => {
      const made = Date.now() - DAY - 1;
      const { id } = await invite(address(), made);
      await expect(mailOf(id, made)).resolves.toBe("waiting");
      // Before anyone clears it: a server that lost its mail settings never does.
      await expect(mailOf(id)).resolves.toBe("failed");
      const later = another(emailWriter(SITE));
      later.start();
      await waitFor("the pages to be told", () => told === 1);
      await later.stop();
      expect(mails).toHaveLength(0);
      await expect(mailOf(id)).resolves.toBe("failed");
    },
    LATE
  );

  it(
    "is dropped by a server that no longer knows its address, and the codes still go",
    async () => {
      const email = address();
      const { id } = await invite(email);
      const signIn = new EmailSignIn(pool, {
        kick: () => {
          count += 1;
        },
        people,
        secrets,
      });
      await signIn.ask(
        { device: "Chrome", email, ip: "198.51.7.2", lang: "pt" },
        undefined
      );
      const later = another(emailWriter(undefined));
      later.start();
      await waitFor("an empty queue", async () => (await queued()) === 0);
      await later.stop();
      expect(mails).toHaveLength(1);
      expect(mails[0]?.text).toMatch(/^\d{6}$/mu);
      expect(told).toBe(1);
      expect(log).toStrictEqual([
        "[email] not sent, given up: no address to open",
      ]);
      await expect(mailOf(id)).resolves.toBe("failed");
    },
    LATE
  );

  it(
    "doesn't read as on its way where the server emails no invite, and one that went still went",
    async () => {
      const silent = new PostgresAdministration(pool);
      const gone = await invite(address());
      await emptied();
      const waiting = await invite(address());
      const read = async (from: PostgresAdministration) => {
        const list = await from.invites(FIXTURE.owner);
        return [gone.id, waiting.id].map(
          (id) => list.find((row) => row.id === id)?.mail
        );
      };
      await expect(read(admin)).resolves.toStrictEqual(["sent", "waiting"]);
      await expect(read(silent)).resolves.toStrictEqual(["sent", "failed"]);
    },
    LATE
  );
});
