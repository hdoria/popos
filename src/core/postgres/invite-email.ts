// The email that takes an invite to whoever it is for (docs/adr/0013). It is
// queued in the transaction that makes the invite and carries no secret:
// whoever reads that inbox comes in with a code of their own.
import type { PoolClient } from "pg";

import type { InviteMail } from "../../shared/administration";
import { queueEmail } from "./email-codes";
import { limited, LONGEST_WINDOW } from "./email-limits";
import type { EmailSecrets } from "./email-secrets";

const HOUR = 60 * 60_000;
// It outlives a night with the server off, never the week of its invite.
const GOOD_FOR = 24 * HOUR;

// How this server emails an invite. Without an SMTP server, or an address of its
// own to write in the message, there is none, and an invite is only its link.
export interface InviteEmails {
  kick: () => void;
  queue: (c: PoolClient, invite: InviteEmail) => Promise<InviteMail>;
}

// An invite just made, or renewed. `mail`: whether the message with it is on
// its way, when this server sends them.
export interface NewInvite {
  code: string;
  expiresAt: number;
  id: string;
  mail?: InviteMail;
}

export interface InviteEmail {
  email: string;
  id: string;
  lang: string;
  maker: string;
  now: number;
}

// Who writes to a stranger here is a member of the team, but the stranger never
// asked. So one address hears little however many invite it, and one member
// can't write to a whole list. Whoever is past their own limit spends nothing of
// an address's, or they would keep the others from writing to it.
const inviteLanes = ({ email, maker }: InviteEmail) => [
  { most: 30, of: ["invites of", maker], window: HOUR },
  { most: 100, of: ["invites of today", maker], window: LONGEST_WINDOW },
  { most: 3, of: ["invite to", email], window: HOUR },
  { most: 6, of: ["invite to today", email], window: LONGEST_WINDOW },
];

// Invites that were used or taken back: a message still to go leaves with them,
// and the address in it.
export async function dropInviteEmails(
  c: PoolClient,
  ids: readonly string[]
): Promise<void> {
  await c.query("DELETE FROM email_outbox WHERE invite_id = ANY($1)", [ids]);
}

// Past a limit the invite is still made, and whoever made it reads that its
// message didn't go: its link works all the same.
export async function queueInviteEmail(
  c: PoolClient,
  secrets: EmailSecrets,
  invite: InviteEmail
): Promise<InviteMail> {
  const { email, id, lang, now } = invite;
  await c.query("UPDATE invites SET emailed = false WHERE hash = $1", [id]);
  if ((await limited(c, secrets, inviteLanes(invite), now)) !== undefined) {
    return "failed";
  }
  await queueEmail(c, secrets, {
    email,
    expiresAt: now + GOOD_FOR,
    inviteId: id,
    kind: "invite",
    lang,
    now,
    says: {},
  });
  return "waiting";
}
