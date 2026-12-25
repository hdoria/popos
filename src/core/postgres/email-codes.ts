// The codes sent by email and the messages that carry them, as rows in the
// caller's transaction (docs/adr/0013). Signing in (email-sign-in.ts) and
// confirming one's own address (my-email.ts) use the same ones.
import { randomInt, randomUUID } from "node:crypto";

import type { PoolClient } from "pg";

import { isLang } from "../../shared/lang";
import type { Lang } from "../../shared/lang";
import { CODE_DIGITS, typedCode } from "../../shared/sign-in-email";
import type { PendingEmail } from "../../shared/sign-in-email";
import { isSecondClick, SECOND_CLICK_MS } from "./device-keys";
import { sameText } from "./email-secrets";
import type { EmailSecrets } from "./email-secrets";

const CODE_MS = 10 * 60_000;
const RESEND_MS = 30_000;
const MOST_TRIES = 5;

export interface CodeRow {
  attempts: number;
  code_hash: string;
  created_at: string;
  email: string;
  expires_at: string;
  id: string;
  lang: string;
  proven_at: string | null;
  unsent: boolean;
}

export type EmailKind = "changed" | "confirm" | "invite" | "sign-in";

export interface Wrong {
  left: number;
  status: "wrong";
}

export const CODE_COLUMNS =
  "id, email, code_hash, lang, attempts, created_at, expires_at, proven_at, unsent";

// Once the code was right there is no wait for another (EmailSignIn.ask).
export const pendingOf = (row: CodeRow): PendingEmail => ({
  email: row.email,
  expiresAt: Number(row.expires_at),
  resendAt: row.proven_at === null ? Number(row.created_at) + RESEND_MS : 0,
});

export const langIn = (lang: string): Lang => (isLang(lang) ? lang : "en");

export const codeMatches = (
  secrets: EmailSecrets,
  row: CodeRow,
  typed: unknown
): boolean =>
  sameText(row.code_hash, secrets.codeHash(row.id, typedCode(typed) ?? ""));

export async function deleteCode(c: PoolClient, id: string): Promise<void> {
  await c.query("DELETE FROM email_codes WHERE id = $1", [id]);
}

// A request that let someone in, or took someone new to their name, stays for as
// long as a second click on it may come, with nothing left of its code: neither
// the hash nor the message, if it hadn't gone. `proven_at` is when that was. The
// clock may have been set back since the code was asked for.
export async function spendCode(
  c: PoolClient,
  id: string,
  now: number
): Promise<void> {
  await c.query("DELETE FROM email_outbox WHERE code_id = $1", [id]);
  await c.query(
    `UPDATE email_codes SET code_hash = '', proven_at = $2,
       expires_at = greatest($3, created_at + 1) WHERE id = $1`,
    [id, now, now + SECOND_CLICK_MS]
  );
}

export const isSpent = (row: CodeRow): boolean => row.code_hash === "";

// The address a code proved, under an id of its own and with its time from now,
// by the clock as it is now. It keeps nothing of the code, and takes none: it has
// no tries.
export async function writeProof(
  c: PoolClient,
  { email, lang }: CodeRow,
  p: { expiresAt: number; id: string; now: number }
): Promise<void> {
  await c.query(
    `INSERT INTO email_codes (id, purpose, email, code_hash, lang, attempts, created_at, expires_at, proven_at)
     VALUES ($1, 'sign-in', $2, 'proved', $3, $4, $5, $6, $5)`,
    [p.id, email, lang, MOST_TRIES, p.now, p.expiresAt]
  );
}

// Whether the code this request was used with, sent again, still opens.
export const takesCodeAgain = (row: CodeRow, now: number): boolean =>
  isSpent(row) &&
  row.attempts < MOST_TRIES &&
  isSecondClick(Number(row.proven_at), now);

// One try less. The last one takes the code with it.
export async function missedCode(c: PoolClient, row: CodeRow): Promise<Wrong> {
  const left = MOST_TRIES - row.attempts - 1;
  await c.query(
    left > 0
      ? "UPDATE email_codes SET attempts = attempts + 1 WHERE id = $1"
      : "DELETE FROM email_codes WHERE id = $1",
    [row.id]
  );
  return { left, status: "wrong" };
}

export async function queueEmail(
  c: PoolClient,
  secrets: EmailSecrets,
  p: {
    codeId?: string;
    email: string;
    expiresAt: number;
    inviteId?: string;
    kind: EmailKind;
    lang: string;
    now: number;
    personId?: string | undefined;
    says: { code?: string; device?: string };
  }
): Promise<void> {
  const id = randomUUID();
  await c.query(
    `INSERT INTO email_outbox (id, kind, email, person_id, code_id, lang, sealed, next_at, created_at, expires_at, invite_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $9, $10)`,
    [
      id,
      p.kind,
      p.email,
      p.personId ?? null,
      p.codeId ?? null,
      p.lang,
      secrets.sealer.seal([id], JSON.stringify(p.says)),
      p.now,
      p.expiresAt,
      p.inviteId ?? null,
    ]
  );
}

// A new code for this address, and the message that takes it there. `device`:
// which one asks, from a fixed list, since the message says it.
export async function writeCode(
  c: PoolClient,
  secrets: EmailSecrets,
  p: {
    device: string;
    email: string;
    id: string;
    lang: Lang;
    now: number;
    personId?: string;
  }
): Promise<PendingEmail> {
  const code = String(randomInt(10 ** CODE_DIGITS)).padStart(CODE_DIGITS, "0");
  const expiresAt = p.now + CODE_MS;
  const kind = p.personId === undefined ? "sign-in" : "confirm";
  await c.query(
    `INSERT INTO email_codes (id, purpose, email, person_id, code_hash, lang, created_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      p.id,
      kind,
      p.email,
      p.personId ?? null,
      secrets.codeHash(p.id, code),
      p.lang,
      p.now,
      expiresAt,
    ]
  );
  await queueEmail(c, secrets, {
    codeId: p.id,
    email: p.email,
    expiresAt,
    kind,
    lang: p.lang,
    now: p.now,
    personId: p.personId,
    says: { code, device: p.device },
  });
  return { email: p.email, expiresAt, resendAt: p.now + RESEND_MS };
}
