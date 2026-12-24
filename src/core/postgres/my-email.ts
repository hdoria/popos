// The address each person signs in with, which only they set, by proving they
// read it (docs/adr/0013).
import type { Pool, PoolClient } from "pg";

import type { Lang } from "../../shared/lang";
import { signInEmail } from "../../shared/sign-in-email";
import type {
  ConfirmedEmail,
  MyEmail,
  PendingEmail,
} from "../../shared/sign-in-email";
import {
  actorOf,
  audit,
  lockAdministration,
  refuse,
  revokeInvitesFor,
  shareAdministration,
} from "./administration";
import { deviceIdFromHash } from "./devices";
import {
  CODE_COLUMNS,
  codeMatches,
  deleteCode,
  missedCode,
  pendingOf,
  queueEmail,
  writeCode,
} from "./email-codes";
import type { CodeRow } from "./email-codes";
import { confirmLanes, limited } from "./email-limits";
import type { EmailSecrets } from "./email-secrets";
import { emailOf, emailTaken, setEmail } from "./person-emails";
import { transaction } from "./transaction";

// The notice to an address that someone stopped using.
const NOTICE_MS = 24 * 60 * 60_000;

export interface MyDevice {
  device: string;
  personId: string;
}

export class PostgresMyEmail {
  private readonly kick: () => void;
  private readonly pool: Pool;
  private readonly secrets: EmailSecrets;

  constructor(pool: Pool, o: { kick: () => void; secrets: EmailSecrets }) {
    this.kick = o.kick;
    this.pool = pool;
    this.secrets = o.secrets;
  }

  async read(me: MyDevice, now = Date.now()): Promise<MyEmail> {
    return await transaction(this.pool, async (c) => {
      const { rows } = await c.query<{ confirmed_at: string; email: string }>(
        "SELECT email, confirmed_at FROM person_emails WHERE person_id = $1",
        [me.personId]
      );
      const [mine] = rows;
      const waiting = await this.waiting(c, me, now);
      const keys = await c.query<{ created_at: string; hash: string }>(
        "SELECT hash, created_at FROM person_keys WHERE person_id = $1",
        [me.personId]
      );
      const here = keys.rows.find(
        ({ hash }) => deviceIdFromHash(hash) === me.device
      );
      return {
        ...(mine
          ? { confirmedAt: Number(mine.confirmed_at), email: mine.email }
          : {}),
        ...(waiting
          ? { pending: { ...pendingOf(waiting), unsent: waiting.unsent } }
          : {}),
        ...(here ? { signedInAt: Number(here.created_at) } : {}),
      };
    });
  }

  // A code to an address this person says is theirs. Nothing changes until it
  // comes back on this same device.
  async ask(
    p: MyDevice & { email: unknown; from: string; lang: Lang },
    now = Date.now()
  ): Promise<PendingEmail | { retryAt: number }> {
    const email = signInEmail(p.email) ?? refuse("email-invalid");
    const asked = await transaction(this.pool, async (c) => {
      await shareAdministration(c);
      const actor = await actorOf(c, p.personId);
      const last = await this.waiting(c, p, now);
      const pending = last && pendingOf(last);
      if (pending?.email === email && pending.resendAt > now) {
        return pending;
      }
      const lanes = confirmLanes(actor.id);
      const retryAt = await limited(c, this.secrets, lanes, now);
      if (retryAt !== undefined) {
        return { retryAt };
      }
      const id = this.idOf(p);
      await deleteCode(c, id);
      return await writeCode(c, this.secrets, {
        device: p.from,
        email,
        id,
        lang: p.lang,
        now,
        personId: actor.id,
      });
    });
    this.kick();
    return asked;
  }

  // Whether another person has the address is said only now, to someone who
  // reads its mail. The address it replaces is told, and opens nothing from
  // this commit on.
  async confirm(
    me: MyDevice,
    code: unknown,
    now = Date.now()
  ): Promise<ConfirmedEmail> {
    const done = await transaction<ConfirmedEmail>(this.pool, async (c) => {
      await lockAdministration(c);
      const actor = await actorOf(c, me.personId);
      const row = await this.waiting(c, me, now);
      if (!row) {
        return { status: "gone" };
      }
      if (!codeMatches(this.secrets, row, code)) {
        return await missedCode(c, row);
      }
      await deleteCode(c, row.id);
      return await this.write(c, actor.id, row, now);
    });
    this.kick();
    return done;
  }

  private async write(
    c: PoolClient,
    personId: string,
    { email, lang }: CodeRow,
    now: number
  ): Promise<ConfirmedEmail> {
    const before = await emailOf(c, personId);
    const first = before === undefined;
    if (before !== email && (await emailTaken(c, email))) {
      return { status: "taken" };
    }
    const confirmedAt = await setEmail(c, personId, email, now);
    await revokeInvitesFor(c, email, {
      actor: personId,
      now,
      reason: "address-in-use",
    });
    if (before !== email) {
      await audit(c, {
        actor: personId,
        at: now,
        detail: { first },
        kind: "person.email",
        target: personId,
      });
    }
    if (before !== undefined && before !== email) {
      await queueEmail(c, this.secrets, {
        email: before,
        expiresAt: now + NOTICE_MS,
        kind: "changed",
        lang,
        now,
        personId,
        says: { device: "" },
      });
    }
    return { confirmedAt, email, status: "done" };
  }

  // One row per person and device, so asking again replaces it.
  private idOf(me: MyDevice): string {
    return this.secrets.mark("confirm", me.personId, me.device);
  }

  private async waiting(
    c: PoolClient,
    me: MyDevice,
    now: number
  ): Promise<CodeRow | undefined> {
    const { rows } = await c.query<CodeRow>(
      `SELECT ${CODE_COLUMNS} FROM email_codes
        WHERE id = $1 AND purpose = 'confirm' AND person_id = $2 AND expires_at > $3 FOR UPDATE`,
      [this.idOf(me), me.personId, now]
    );
    return rows[0];
  }
}
