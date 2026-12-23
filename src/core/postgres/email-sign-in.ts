// Signing in with a code sent by email (docs/adr/0013): asking for one and
// using it.
//
// Asking never looks at who the address belongs to. It does the same work and
// answers the same for everyone, and whether anything is sent is decided later,
// when the message's turn comes (email-outbox.ts). A code opens only for the
// browser or app that asked: the row's id is the hash of a secret that one
// alone holds.
import { randomBytes, randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";

import type { Lang } from "../../shared/lang";
import type { PendingEmail } from "../../shared/sign-in-email";
import type { Invite, InviteInfo, Person } from "../../shared/types";
import { hashSecret, newKey } from "../people-rules";
import { shareAdministration } from "./administration";
import { keepKey } from "./device-keys";
import {
  CODE_COLUMNS,
  codeMatches,
  deleteCode,
  langIn,
  missedCode,
  pendingOf,
  writeCode,
} from "./email-codes";
import type { CodeRow, Wrong } from "./email-codes";
import { limited, signInLanes } from "./email-limits";
import type { Asker } from "./email-limits";
import { sameText } from "./email-secrets";
import type { EmailSecrets } from "./email-secrets";
import { mayJoin, openInviteFor } from "./invite-rows";
import type { PostgresPeople } from "./people";
import { emailTaken } from "./person-emails";
import { openSince } from "./person-suspension";
import { transaction } from "./transaction";

// Once the code was right, how long someone new has to say their name.
const JOIN_MS = 30 * 60_000;
const FLOW = /^[\w-]{43}$/u;

const newSecret = (): string => randomBytes(32).toString("base64url");

export type Asked =
  | ({ flow: string; status: "sent" } & PendingEmail)
  // This browser's last code is too recent for another. It still works.
  | ({ status: "early" } & PendingEmail)
  | { retryAt: number; status: "limited" };

export type Used =
  | { email: string; key: string; status: "in" }
  // The address is proved and an invite waits for it. `flow`: the secret that
  // holds the proof from now on, unless the code had already been typed.
  | { flow?: string; status: "join" }
  | { status: "gone" }
  | Wrong;

export type Flow = PendingEmail & { lang: Lang; proven: boolean };

async function held(
  c: PoolClient,
  flow: unknown,
  now: number
): Promise<CodeRow | undefined> {
  if (typeof flow !== "string" || !FLOW.test(flow)) {
    return undefined;
  }
  const { rows } = await c.query<CodeRow>(
    `SELECT ${CODE_COLUMNS} FROM email_codes
      WHERE id = $1 AND purpose = 'sign-in' AND expires_at > $2 FOR UPDATE`,
    [hashSecret(flow), now]
  );
  return rows[0];
}

// Whoever signs in with this address and may come in now. An account reactivated
// after the code was asked for takes only newer ones.
async function personWith(
  c: PoolClient,
  row: CodeRow
): Promise<string | undefined> {
  const { rows } = await c.query<{ id: string }>(
    `SELECT p.id FROM person_emails e JOIN people p ON p.id = e.person_id
      WHERE e.email = $1 AND p.active AND ${openSince("$2")} FOR SHARE`,
    [row.email, row.created_at]
  );
  return rows[0]?.id;
}

export class EmailSignIn {
  private readonly kick: () => void;
  private readonly people: PostgresPeople;
  private readonly pool: Pool;
  private readonly secrets: EmailSecrets;

  // `kick`: a message waits to go.
  constructor(
    pool: Pool,
    o: { kick: () => void; people: PostgresPeople; secrets: EmailSecrets }
  ) {
    this.kick = o.kick;
    this.people = o.people;
    this.pool = pool;
    this.secrets = o.secrets;
  }

  // A code for whoever asks, known here or not. `flow`: the secret this browser
  // got the last time, whose code this one replaces. Someone else's asking for
  // the same address leaves this one alone, or anyone could undo it.
  async ask(
    p: { asker: Asker; device: string; email: string; lang: Lang },
    flow: unknown,
    now = Date.now()
  ): Promise<Asked> {
    // Never the secret that came with the request: whoever planted it in this
    // browser would hold it too.
    const secret = newSecret();
    const asked = await transaction<Asked>(this.pool, async (c) => {
      const last = await held(c, flow, now);
      if (last && last.email === p.email && last.proven_at === null) {
        const pending = pendingOf(last);
        if (pending.resendAt > now) {
          return { status: "early", ...pending };
        }
      }
      const lanes = signInLanes(p.email, p.asker);
      const retryAt = await limited(c, this.secrets, lanes, now);
      if (retryAt !== undefined) {
        return { retryAt, status: "limited" };
      }
      if (last) {
        await deleteCode(c, last.id);
      }
      const made = await writeCode(c, this.secrets, {
        device: p.device,
        email: p.email,
        id: hashSecret(secret),
        lang: p.lang,
        now,
      });
      return { flow: secret, status: "sent", ...made };
    });
    if (asked.status === "sent") {
      this.kick();
    }
    return asked;
  }

  // What this browser is waiting for, to show the right step again.
  async flow(flow: unknown, now = Date.now()): Promise<Flow | undefined> {
    return await transaction(this.pool, async (c) => {
      const row = await held(c, flow, now);
      return (
        row && {
          ...pendingOf(row),
          lang: langIn(row.lang),
          proven: row.proven_at !== null,
        }
      );
    });
  }

  async forget(flow: unknown): Promise<void> {
    if (typeof flow === "string" && FLOW.test(flow)) {
      await this.pool.query(
        "DELETE FROM email_codes WHERE id = $1 AND purpose = 'sign-in'",
        [hashSecret(flow)]
      );
    }
  }

  // The code, once. A right one from someone who may not come in now (suspended,
  // removed or never here) reads as a wrong one. The person is held until their
  // key is written: a suspension under way ends first and wins, and one that
  // comes after takes the key with the others.
  async use(
    flow: unknown,
    code: unknown,
    label: string,
    now = Date.now()
  ): Promise<Used> {
    return await transaction<Used>(this.pool, async (c) => {
      await shareAdministration(c);
      const row = await held(c, flow, now);
      if (!row) {
        return { status: "gone" };
      }
      if (row.proven_at !== null) {
        return { status: "join" };
      }
      if (!codeMatches(this.secrets, row, code)) {
        return await missedCode(c, row);
      }
      const person = await personWith(c, row);
      if (person !== undefined) {
        await deleteCode(c, row.id);
        const key = newKey();
        await keepKey(c, key, { label, now, personId: person });
        return { email: row.email, key, status: "in" };
      }
      if (await mayJoin(c, row.email, now)) {
        // From here no code is asked for, so whoever planted the old secret in
        // this browser must not hold the new one.
        const secret = newSecret();
        await c.query("DELETE FROM email_outbox WHERE code_id = $1", [row.id]);
        await c.query(
          "UPDATE email_codes SET id = $2, proven_at = $3, expires_at = $4 WHERE id = $1",
          [row.id, hashSecret(secret), now, now + JOIN_MS]
        );
        return { flow: secret, status: "join" };
      }
      return await missedCode(c, row);
    });
  }

  // The invite whoever proved this address may accept.
  async invite(flow: unknown, now = Date.now()): Promise<InviteInfo> {
    const pending = await this.flow(flow, now);
    return pending?.proven === true
      ? await this.people.emailInviteInfo(pending.email, now)
      : {};
  }

  // Someone new comes in by the address they proved, as an invite's link does.
  async join(
    flow: unknown,
    name: unknown,
    more: { about?: unknown; label: string; lang: Lang },
    now = Date.now()
  ): Promise<
    { invite: Invite; key: string; person: Person } | { error: string }
  > {
    return await this.people.accept(
      async (c) => {
        const row = await held(c, flow, now);
        if (
          !row ||
          row.proven_at === null ||
          (await emailTaken(c, row.email))
        ) {
          return null;
        }
        const invite = await openInviteFor(c, row.email, now, true);
        if (!invite) {
          return null;
        }
        await deleteCode(c, row.id);
        return { email: row.email, invite };
      },
      name,
      now,
      more
    );
  }

  // Proof, for this browser's cookie, that this email signed in there. It opens
  // nothing: it only counts its requests apart from strangers' (email-limits.ts).
  knownBrowser(email: string): string {
    const browser = randomUUID();
    return `${browser}.${this.secrets.mark("known", browser, email)}`;
  }

  browserKnows(proof: unknown, email: string): string | undefined {
    const [browser = "", mark = ""] =
      typeof proof === "string" ? proof.split(".", 2) : [];
    return sameText(mark, this.secrets.mark("known", browser, email))
      ? browser
      : undefined;
  }
}
