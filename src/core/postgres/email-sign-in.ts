// Signing in with a code sent by email (docs/adr/0013): asking for one and
// using it.
//
// Asking never looks at who the address belongs to. It does the same work and
// answers the same for everyone, and whether anything is sent is decided later,
// when the message's turn comes (email-outbox.ts). A code opens only for the
// browser or app that asked: the row's id is the hash of a secret that one
// alone holds.
import { randomBytes } from "node:crypto";

import type { Pool, PoolClient } from "pg";

import type { Lang } from "../../shared/lang";
import { typedCode } from "../../shared/sign-in-email";
import type { PendingEmail } from "../../shared/sign-in-email";
import type { Invite, InviteInfo, Person } from "../../shared/types";
import { hashSecret } from "../people-rules";
import { shareAdministration } from "./administration";
import { isSecondClick, keepKey } from "./device-keys";
import {
  CODE_COLUMNS,
  codeMatches,
  deleteCode,
  isSpent,
  langIn,
  missedCode,
  pendingOf,
  spendCode,
  writeCode,
} from "./email-codes";
import type { CodeRow, Wrong } from "./email-codes";
import { signInLimited } from "./email-limits";
import type { EmailSecrets } from "./email-secrets";
import { mayJoin, openInviteFor } from "./invite-rows";
import type { InviteRow } from "./invite-rows";
import { knownBrowser, rememberBrowser } from "./known-browsers";
import type { PostgresPeople } from "./people";
import { emailTaken } from "./person-emails";
import { openSince } from "./person-suspension";
import { transaction } from "./transaction";

// Once the code was right, how long someone new has to say their name.
const JOIN_MS = 30 * 60_000;
const FLOW = /^[\w-]{43}$/u;

const newSecret = (): string => randomBytes(32).toString("base64url");
const secretIn = (flow: unknown): string =>
  typeof flow === "string" ? flow : "";

export type Asked =
  | ({ flow: string; status: "sent" } & PendingEmail)
  // This browser's last code is too recent for another. It still works.
  | ({ status: "early" } & PendingEmail)
  | { retryAt: number; status: "limited" };

type Again = { key: string; status: "in" } | { status: "gone" };

export type Used =
  | Again
  // The address is proved and an invite waits for it. `flow`: the secret that
  // holds the proof from now on, unless it is the one that came with the code.
  | { flow?: string; status: "join" }
  | Wrong;

export type Flow = PendingEmail & { lang: Lang; proven: boolean };

export type Joined =
  | { changed: Offer }
  | { error: string }
  | { invite: Invite; key: string; person: Person }
  // The same yes again, just after the one that let them in.
  | { key: string };

// What lets someone in on a request: the code, or the invite their page showed,
// by its mark, with their name.
type Yes = readonly ["code" | "invite", string];
const yesByCode = (code: unknown): Yes => ["code", typedCode(code) ?? ""];

// An invite as its page shows it. `shown` comes back with the person's yes and
// says which one that was for.
export interface Offer {
  info: InviteInfo;
  shown: string;
}

// Good only with the request it was made for, and tells nothing of the invite.
const markOf = (row: CodeRow, invite: InviteRow): string =>
  hashSecret(`${row.id}:${invite.hash}`);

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
  // the same address leaves this one alone, or anyone could undo it. `known`: the
  // secret of a browser that signed in before.
  async ask(
    p: {
      device: string;
      email: string;
      ip: string;
      known?: string | undefined;
      lang: Lang;
    },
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
      const browser = await knownBrowser(c, p.known, p.email, now);
      const retryAt = await signInLimited(
        c,
        this.secrets,
        { asker: { browser, ip: p.ip }, email: p.email },
        now
      );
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

  // The key a yes gives comes from it and from the server's own key, as when a
  // server moves into a folder (src/server/folder-key.ts): the same yes twice
  // gives the same one. Without the request's secret nobody can tell it, and
  // that is kept nowhere here.
  private keyFor(flow: unknown, [kind, said]: Yes): string {
    return `p_${this.secrets.mark("key", kind, secretIn(flow), said)}`;
  }

  // The secret of a proved address, which comes from the code that proved it the
  // same way. From there on no code is asked for, so whoever planted the
  // request's own secret in this browser must not be able to tell this one.
  private proofFor(flow: unknown, code: unknown): string {
    return this.secrets.mark("proof", secretIn(flow), typedCode(code) ?? "");
  }

  // The same yes again on a request that has just let someone in: a second click,
  // whose first answer the browser gave up on. It gives the key the first one
  // gave, and never another. Whatever ends a person's access takes their keys or
  // their address, and disconnecting a device takes its key: finding both is
  // enough. Anything else ends the request, or whoever held its secret could go on
  // guessing the code. The caller holds the request and shares the administration
  // lock.
  private async again(
    c: PoolClient,
    row: CodeRow,
    o: { flow: unknown; now: number; yes: Yes }
  ): Promise<Again> {
    const key = this.keyFor(o.flow, o.yes);
    const { rowCount } = await c.query(
      `SELECT 1 FROM person_keys k JOIN person_emails e ON e.person_id = k.person_id
        WHERE k.hash = $1 AND e.email = $2`,
      [hashSecret(key), row.email]
    );
    if (rowCount === 1 && isSecondClick(Number(row.proven_at), o.now)) {
      return { key, status: "in" };
    }
    await deleteCode(c, row.id);
    return { status: "gone" };
  }

  // The same right code again from someone new, whose name isn't said yet: the
  // proof the first one made is still there, and only just.
  private static async justProved(
    c: PoolClient,
    proof: string,
    now: number
  ): Promise<boolean> {
    const row = await held(c, proof, now);
    return (
      row !== undefined &&
      !isSpent(row) &&
      isSecondClick(Number(row.proven_at), now)
    );
  }

  // What this browser is waiting for, to show the right step again. Opened again
  // before the answer to its code came, it asks for the code as it did: the same
  // one still opens, and no secret does without it.
  async flow(flow: unknown, now = Date.now()): Promise<Flow | undefined> {
    return await transaction(this.pool, async (c) => {
      const row = await held(c, flow, now);
      return (
        row && {
          ...pendingOf(row),
          lang: langIn(row.lang),
          proven: row.proven_at !== null && !isSpent(row),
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

  // The code, once, or a few times in a row. A right one from someone who may not
  // come in now (suspended, removed or never here) reads as a wrong one. The
  // person is held until their key is written: a suspension under way ends first
  // and wins, and one that comes after takes the key with the others.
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
      const proof = this.proofFor(flow, code);
      if (isSpent(row)) {
        return (await EmailSignIn.justProved(c, proof, now))
          ? { flow: proof, status: "join" }
          : await this.again(c, row, { flow, now, yes: yesByCode(code) });
      }
      if (row.proven_at !== null) {
        return { status: "join" };
      }
      if (!codeMatches(this.secrets, row, code)) {
        return await missedCode(c, row);
      }
      const person = await personWith(c, row);
      if (person !== undefined) {
        await spendCode(c, row.id, now);
        const key = this.keyFor(flow, yesByCode(code));
        await keepKey(c, key, { label, now, personId: person });
        return { key, status: "in" };
      }
      if (await mayJoin(c, row.email, now)) {
        // The proof is a row of its own, with its time from now by the clock as
        // it is now. The request stays for a second click, as any that was used.
        await c.query(
          `INSERT INTO email_codes (id, purpose, email, code_hash, lang, created_at, expires_at, proven_at)
           VALUES ($1, 'sign-in', $2, $3, $4, $5, $6, $5)`,
          [
            hashSecret(proof),
            row.email,
            row.code_hash,
            row.lang,
            now,
            now + JOIN_MS,
          ]
        );
        await spendCode(c, row.id, now);
        return { flow: proof, status: "join" };
      }
      return await missedCode(c, row);
    });
  }

  // The invite whoever proved this address may accept: the newest made for it.
  async invite(
    flow: unknown,
    now = Date.now()
  ): Promise<Offer | { info: InviteInfo; shown?: undefined }> {
    return await transaction(this.pool, async (c) => {
      const row = await held(c, flow, now);
      if (!row || row.proven_at === null || isSpent(row)) {
        return { info: {} };
      }
      const invite = await openInviteFor(c, row.email, now);
      return invite ? await this.offer(c, row, invite) : { info: {} };
    });
  }

  private async offer(
    c: PoolClient,
    row: CodeRow,
    invite: InviteRow
  ): Promise<Offer> {
    return {
      info: await this.people.infoOf(c, invite),
      shown: markOf(row, invite),
    };
  }

  // Someone new comes in by the address they proved, as an invite's link does,
  // and only by the invite they were shown. The newest one may be another by
  // now, with another role: then nothing is written, and they see that one first.
  // The same yes twice in a row makes one person, and each answer lets them in.
  async join(
    flow: unknown,
    name: unknown,
    more: {
      about?: unknown;
      label: string;
      lang: Lang;
      shown: string | undefined;
    },
    now = Date.now()
  ): Promise<Joined> {
    const yes: Yes = ["invite", more.shown ?? ""];
    const seen: { other?: Offer; spent?: boolean } = {};
    const joined = await this.people.accept(
      async (c) => {
        const row = await held(c, flow, now);
        seen.spent = row && isSpent(row);
        if (
          !row ||
          seen.spent === true ||
          row.proven_at === null ||
          (await emailTaken(c, row.email))
        ) {
          return null;
        }
        const invite = await openInviteFor(c, row.email, now, true);
        if (!invite) {
          return null;
        }
        if (markOf(row, invite) !== more.shown) {
          seen.other = await this.offer(c, row, invite);
          return null;
        }
        await spendCode(c, row.id, now);
        return { email: row.email, invite };
      },
      name,
      now,
      { ...more, key: this.keyFor(flow, yes) }
    );
    if (seen.other !== undefined) {
      return { changed: seen.other };
    }
    if (seen.spent !== true) {
      return joined;
    }
    const second = await transaction<Again>(this.pool, async (c) => {
      await shareAdministration(c);
      const row = await held(c, flow, now);
      return row && isSpent(row)
        ? await this.again(c, row, { flow, now, yes })
        : { status: "gone" };
    });
    return second.status === "in" ? { key: second.key } : joined;
  }

  // What a browser that just came in keeps, so its next requests count apart from
  // strangers'. It opens nothing. A second click has the same key, and gets the
  // same here.
  async remember(
    key: string,
    before: unknown,
    now = Date.now()
  ): Promise<string> {
    const secret = this.secrets.mark("known", key);
    await transaction(this.pool, async (c) => {
      await rememberBrowser(c, { before, key, now, secret });
    });
    return secret;
  }
}
