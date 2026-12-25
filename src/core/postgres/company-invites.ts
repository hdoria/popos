// Which invite someone new may accept with their account at the company's
// provider (docs/adr/0014), in the caller's transaction.
//
// The provider's word for an email picks an invite, never a person, and only
// where whoever invited had already written that same address. An invite that
// names no address is whoever has its link's, as it is without this account,
// unless the provider says they are someone who is here.
import type { PoolClient } from "pg";

import { companyAccountTaken } from "./company-accounts";
import { openInviteById, openInviteFor } from "./invite-rows";
import type { InviteRow } from "./invite-rows";
import { emailTaken } from "./person-emails";

// Who came back from the provider, and with what.
export interface Newcomer {
  // Only an address the provider says it checked.
  email?: string;
  // The invite whose link they left from. None: they came by the sign-in page,
  // as an invite sent by email has them do.
  invite?: string;
  issuer: string;
  subject: string;
}

// gone: the link's invite lets no one in any more. uninvited: no invite is for
// this account, or it is already someone's here, who may be suspended.
export type NoInvite = "gone" | "uninvited";

// An account or an address that is someone's here has no invite, as with a code
// sent to it (invite-rows.ts, mayJoin): it would let a suspended person back in
// under another name, or make two of one.
const isNew = async (c: PoolClient, who: Newcomer): Promise<boolean> =>
  !(await companyAccountTaken(c, who)) &&
  (who.email === undefined || !(await emailTaken(c, who.email)));

export async function inviteFor(
  c: PoolClient,
  who: Newcomer,
  now: number,
  spend = false
): Promise<InviteRow | NoInvite> {
  const { email } = who;
  if (who.invite === undefined) {
    const theirs =
      email !== undefined && (await isNew(c, who))
        ? await openInviteFor(c, email, now, spend)
        : undefined;
    return theirs ?? "uninvited";
  }
  const invite = await openInviteById(c, who.invite, now, spend);
  if (!invite) {
    return "gone";
  }
  const meant = invite.email === null || invite.email === email;
  return meant && (await isNew(c, who)) ? invite : "uninvited";
}
