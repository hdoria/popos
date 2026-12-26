// The messages waiting for the SMTP server, sent a few at a time and tried
// again a few times (docs/adr/0013). They wait in the database, so a restart
// loses none, and each is taken for a while by whoever sends it, so none goes
// twice while it is on its way.
import type { Pool, PoolClient } from "pg";

import type { Lang } from "../../shared/lang";
import type { Mail, Mailer } from "../mail/mailer";
import { MailRefusedError } from "../mail/mailer";
import { langIn } from "./email-codes";
import type { EmailKind } from "./email-codes";
import { limited, LONGEST_WINDOW, sendLane } from "./email-limits";
import type { EmailSecrets } from "./email-secrets";
import { awaitsEmail, mayJoin } from "./invite-rows";
import { openSince } from "./person-suspension";
import { transaction } from "./transaction";

const EVERY_MS = 5000;
const SWEEP_MS = 60_000;
// Who sends: most take whatever waits, codes first, and one takes no invite. So
// slow invites never hold every place, and a code still goes while it is good.
const AT_ONCE = { any: 3, codes: 1 };
type Sender = keyof typeof AT_ONCE;
const MOST_TRIES = 5;
// Longer than a send may take, so a message on its way is never taken again.
const TAKEN_MS = 60_000;
const WAIT_MS = [10_000, 30_000, 60_000, 120_000];

export interface EmailSays {
  code?: string;
  device?: string;
  kind: EmailKind;
  lang: Lang;
}

interface Row {
  attempts: number;
  created_at: string;
  email: string;
  id: string;
  invite_id: string | null;
  kind: EmailKind;
  lang: string;
  person_id: string | null;
  sealed: string;
}

interface Options {
  // An invite's message left, or was given up.
  invited?: () => void;
  log?: (line: string) => void;
  mailer: Mailer;
  secrets: EmailSecrets;
  // Whether the code this person waits for in their settings could go changed.
  told?: (personId: string) => void;
  // None: this server has no such message to send.
  write: (says: EmailSays) => Omit<Mail, "to"> | undefined;
}

// What went wrong, in a word a server's log may keep: never the message, which
// may name the address.
function codeOf(error: unknown): string {
  if (!(error instanceof Error)) {
    return "";
  }
  const code = "code" in error ? error.code : undefined;
  const responseCode =
    "responseCode" in error ? error.responseCode : error.cause;
  const said = [code, responseCode].filter(
    (x) =>
      (typeof x === "string" && /^[A-Z0-9_]{1,24}$/u.test(x)) ||
      typeof x === "number"
  );
  return said.join(" ");
}

// What a message says besides its address. Whatever does not read as one, or was
// sealed under another server key (a restored copy), is no message.
function saysOf(
  text: string | undefined
): Pick<EmailSays, "code" | "device"> | undefined {
  const said: unknown = text === undefined ? undefined : JSON.parse(text);
  if (typeof said !== "object" || said === null) {
    return undefined;
  }
  return {
    ...("code" in said && typeof said.code === "string"
      ? { code: said.code }
      : {}),
    ...("device" in said && typeof said.device === "string"
      ? { device: said.device }
      : {}),
  };
}

async function hasPerson(
  c: PoolClient,
  text: string,
  values: readonly unknown[]
): Promise<boolean> {
  const { rowCount } = await c.query(text, [...values]);
  return rowCount === 1;
}

// Whether whoever a message is for may still use what it says.
async function stands(c: PoolClient, row: Row, now: number): Promise<boolean> {
  // To the address a person had: they are told whatever became of them.
  if (row.kind === "changed") {
    return true;
  }
  if (row.kind === "invite") {
    return await awaitsEmail(c, { email: row.email, id: row.invite_id }, now);
  }
  if (row.kind === "confirm") {
    return await hasPerson(c, "SELECT 1 FROM people WHERE id = $1 AND active", [
      row.person_id,
    ]);
  }
  const here = await hasPerson(
    c,
    `SELECT 1 FROM person_emails e JOIN people p ON p.id = e.person_id
      WHERE e.email = $1 AND p.active AND ${openSince("$2")}`,
    [row.email, row.created_at]
  );
  return here || (await mayJoin(c, row.email, now));
}

export class EmailOutbox {
  private readonly o: Options;
  private readonly pool: Pool;
  private readonly busy = new Set<Promise<void>>();
  private readonly sending: Record<Sender, number> = { any: 0, codes: 0 };
  private stopped = false;
  private sweeping: NodeJS.Timeout | undefined;
  private timer: NodeJS.Timeout | undefined;

  constructor(pool: Pool, o: Options) {
    this.o = o;
    this.pool = pool;
  }

  start(): void {
    this.timer = setInterval(() => {
      this.kick();
    }, EVERY_MS);
    this.sweeping = setInterval(() => {
      this.run(this.sweep());
    }, SWEEP_MS);
    this.timer.unref();
    this.sweeping.unref();
    this.run(this.sweep());
    this.kick();
  }

  // What is on its way ends first. The rest waits for the next start.
  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    clearInterval(this.sweeping);
    await Promise.all(this.busy);
    this.o.mailer.close();
  }

  // Something waits: send what is due, a few at a time.
  kick(): void {
    if (this.stopped) {
      return;
    }
    if (this.sending.any < AT_ONCE.any) {
      this.run(this.send("any"));
    } else if (this.sending.codes < AT_ONCE.codes) {
      this.run(this.send("codes"));
    }
  }

  private async send(sender: Sender): Promise<void> {
    this.sending[sender] += 1;
    try {
      await this.drain(sender);
    } finally {
      this.sending[sender] -= 1;
    }
  }

  private run(work: Promise<void>): void {
    const done = this.watched(work);
    this.busy.add(done);
    void (async () => {
      await done;
      this.busy.delete(done);
    })();
  }

  private async watched(work: Promise<void>): Promise<void> {
    try {
      await work;
    } catch (error) {
      this.log("failed", codeOf(error));
    }
  }

  private log(what: string, detail: string): void {
    this.o.log?.(`[email] ${what}${detail ? ` ${detail}` : ""}`);
  }

  private async drain(sender: Sender): Promise<void> {
    const row = this.stopped ? undefined : await this.take(sender, Date.now());
    if (!row) {
      return;
    }
    // Another starts beside this one while there is room.
    this.kick();
    await this.deliver(row);
    await this.drain(sender);
  }

  private async take(sender: Sender, now: number): Promise<Row | undefined> {
    const { rows } = await this.pool.query<Row>(
      `UPDATE email_outbox SET attempts = attempts + 1, next_at = $2
        WHERE id = (SELECT id FROM email_outbox WHERE next_at <= $1 AND expires_at > $1 AND attempts < $3
                       AND ($4 OR kind <> 'invite')
                     ORDER BY kind = 'invite', next_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING id, kind, email, person_id, invite_id, lang, sealed, attempts, created_at`,
      [now, now + TAKEN_MS, MOST_TRIES, sender === "any"]
    );
    return rows[0];
  }

  private async deliver(row: Row): Promise<void> {
    const says = (await this.wanted(row))
      ? saysOf(this.o.secrets.sealer.open([row.id], row.sealed))
      : undefined;
    if (!says) {
      await this.drop(row);
      return;
    }
    const mail = this.o.write({
      ...says,
      kind: row.kind,
      lang: langIn(row.lang),
    });
    if (!mail) {
      this.log("not sent, given up:", "no address to open");
      await this.drop(row);
      return;
    }
    try {
      await this.o.mailer.send({ to: row.email, ...mail });
    } catch (error) {
      const last =
        error instanceof MailRefusedError || row.attempts >= MOST_TRIES;
      this.log(last ? "not sent, given up:" : "not sent yet:", codeOf(error));
      await this.mark(row, true);
      if (!last) {
        await this.pool.query(
          "UPDATE email_outbox SET next_at = $2 WHERE id = $1",
          [row.id, Date.now() + (WAIT_MS[row.attempts - 1] ?? SWEEP_MS)]
        );
        return;
      }
      await this.drop(row);
      return;
    }
    await this.mark(row, false);
    await this.drop(row);
  }

  // Only of an invite, or of a code someone signed in waits for: the page before
  // signing in says the same whatever becomes of a message. Asking for another
  // code in settings keeps the id (my-email.ts), so a code is found through the
  // message that carries it: a replaced one's left the queue with it.
  private async mark(row: Row, unsent: boolean): Promise<void> {
    if (row.kind === "invite") {
      await this.pool.query("UPDATE invites SET emailed = $2 WHERE hash = $1", [
        row.invite_id,
        !unsent,
      ]);
      return;
    }
    const { rowCount } = await this.pool.query(
      `UPDATE email_codes c SET unsent = $2 FROM email_outbox o
        WHERE o.id = $1 AND c.id = o.code_id AND c.purpose = 'confirm' AND c.unsent <> $2`,
      [row.id, unsent]
    );
    if (rowCount === 1 && row.person_id !== null) {
      this.o.told?.(row.person_id);
    }
  }

  // Nobody here has the address, or whoever does may not come in: nothing goes.
  // The page that asked for a code said the same either way, also when too many
  // messages went this hour. Only an invite's maker reads that it didn't go.
  private async wanted(row: Row): Promise<boolean> {
    return await transaction(this.pool, async (c) => {
      const now = Date.now();
      if (!(await stands(c, row, now))) {
        return false;
      }
      const counted = row.kind === "sign-in" || row.kind === "invite";
      const full =
        counted &&
        row.attempts === 1 &&
        (await limited(c, this.o.secrets, [sendLane], now)) !== undefined;
      if (full) {
        this.log("not sent, too many this hour", "");
      }
      return !full;
    });
  }

  private async drop(row: Row): Promise<void> {
    await this.pool.query("DELETE FROM email_outbox WHERE id = $1", [row.id]);
    if (row.kind === "invite") {
      this.o.invited?.();
    }
  }

  private async sweep(): Promise<void> {
    const now = Date.now();
    await this.pool.query("DELETE FROM email_codes WHERE expires_at <= $1", [
      now,
    ]);
    const { rows: gone } = await this.pool.query<{ kind: EmailKind }>(
      "DELETE FROM email_outbox WHERE expires_at <= $1 OR (attempts >= $2 AND next_at <= $1) RETURNING kind",
      [now, MOST_TRIES]
    );
    if (gone.some(({ kind }) => kind === "invite")) {
      this.o.invited?.();
    }
    await this.pool.query("DELETE FROM email_limits WHERE since <= $1", [
      now - LONGEST_WINDOW,
    ]);
  }
}
