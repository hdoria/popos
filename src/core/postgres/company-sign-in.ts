// Signing in with the company's account (docs/adr/0014): the provider the owner
// connects, the accounts people link to themselves and who each one lets in.
//
// An account opens only the person who linked it, already signed in here, or who
// came in with it by an invite (company-invites.ts). The provider's word for an
// email never links or finds anyone who is here: some let people write any
// address in their profile.
//
// What a browser carries on its way there and back is sealed by this server and
// kept nowhere, so a stranger who starts a thousand visits fills no table.
import { randomBytes } from "node:crypto";

import type { Pool, PoolClient } from "pg";

import { COMPANY_LIMITS } from "../../shared/company-sign-in";
import type {
  CompanySignIn,
  MyCompanyAccount,
} from "../../shared/company-sign-in";
import { L } from "../../shared/lang";
import type { Lang } from "../../shared/lang";
import type { InviteInfo } from "../../shared/types";
import { oidcProblem, sentBack } from "../oidc/problem";
import type { OidcProblem } from "../oidc/problem";
import { typedIssuer } from "../oidc/provider";
import type { CompanyClient, Departure, OidcProviders } from "../oidc/provider";
import { hashSecret, newKey } from "../people-rules";
import { INTERNAL_ENV } from "../remote-mcp/reach";
import {
  actorOf,
  audit,
  lockAdministration,
  refuse,
  shareAdministration,
} from "./administration";
import { forgetCompanyAccount } from "./company-accounts";
import { inviteFor } from "./company-invites";
import type { Newcomer, NoInvite } from "./company-invites";
import { keepKey } from "./device-keys";
import type { MyDevice } from "./my-email";
import type { PostgresPeople } from "./people";
import { openSince } from "./person-suspension";
import { Refusal } from "./refusal";
import type { Sealer } from "./sealing";
import { transaction } from "./transaction";

// How long a page here may take to send its person to the provider.
const TICKET_MS = 2 * 60_000;
// How long they may take there, and to say yes back here.
const VISIT_MS = 10 * 60_000;
// Once back, how long someone new has to say their name, as with a code by email.
export const JOIN_MS = 30 * 60_000;
// How long after the yes that linked an account another one for it still opens,
// and with how many keys made since then it no longer does: second clicks, not
// other devices.
const SECOND_CLICK_MS = 10_000;
const MOST_KEYS = 5;
const LONGEST_SEALED = 6000;
const LONGEST_CODE = 200;

interface Row {
  client_id: string;
  connected_at: string;
  issuer: string;
  sealed: string | null;
}

// A browser on its way to the provider and back. `invite`: they left from its
// link, to accept it. `link`: to link the account that comes back to the person
// signed in on that device, not to sign in.
interface Visit {
  at: number;
  clientId: string;
  departure: Departure;
  invite?: string;
  issuer: string;
  link?: MyDevice;
}

// An account the provider vouched for, waiting for its person's yes.
interface Proof {
  account?: string;
  clientId: string;
  issuer: string;
  subject: string;
}

// The same for someone new, who left for the provider at `at`.
type Arrival = Newcomer & Proof & { at: number };

// What their page brings back: which invite it showed, and until when it serves.
type Shown = Arrival & { shown: string; until: number };

// Why someone leaves for the provider, when it isn't only to sign in.
export type Leaving =
  | { invite: string }
  | { me: MyDevice; ticket: unknown }
  | undefined;

export type Left =
  | { status: "failed"; problem: OidcProblem }
  | { status: "go"; url: string; visit: string }
  // off: no provider is connected. stale: too late, or not from this device.
  | { status: "off" | "stale" };

// `elsewhere`: the person who started linking isn't the one signed in now.
// `gone` and `uninvited`: the invite they left from lets no one in, or not that
// account. `stranger`: nobody here linked that account, or they may not come in
// now, and no invite waits for it.
export type CameBack =
  | { account?: string; proof: string; status: "confirm" }
  | { key: string; status: "in" }
  | { problem: OidcProblem; status: "failed" }
  | {
      status:
        | "denied"
        | "elsewhere"
        | "gone"
        | "stale"
        | "stranger"
        | "uninvited";
    }
  | Welcomed;

// Someone new, with an invite for them: what its page shows, and what their
// browser brings with their name. `secret` goes in a cookie and `proof` in the
// page, and neither is good without the other.
export interface Welcomed {
  account?: string;
  info: InviteInfo;
  name?: string;
  proof: string;
  secret: string;
  status: "join";
}

export type Joined =
  // Something about the name, which can be typed again.
  | { account?: string; error: string; info: InviteInfo; status: "again" }
  // Another invite waits for them now. Nothing is written until they say yes to
  // that one, with this proof and the same secret.
  | { account?: string; info: InviteInfo; proof: string; status: "changed" }
  | { key: string; status: "in" }
  // `enough`: this account has come in already, and its yes opens no more keys:
  // there are too many of them, or it is too late. The way in is the provider's
  // page.
  | { status: "enough" | "gone" | "stale" | "uninvited" };

// Why another yes opens nothing. `stale`: the account was unlinked meanwhile.
type NotAgain = "enough" | "stale";

type Entered =
  | { key: string; status: "in" }
  | { status: NotAgain }
  | { status: "stranger" };

export type Linked =
  | { account?: string; status: "linked" }
  | { status: "stale" | "taken" };

export interface Said {
  code: string | null;
  error: string | null;
  issuer: string | null;
  state: string | null;
}

const PROBLEMS: Record<OidcProblem, () => string> = {
  client: () => L("core.companySignIn.notProvider"),
  inside: () => L("core.remote.inside", { variable: INTERNAL_ENV }),
  insecure: () => L("core.remote.insecure"),
  protocol: () => L("core.companySignIn.notProvider"),
  refused: () => L("core.companySignIn.notProvider"),
  stranger: () => L("core.remote.stranger"),
  timeout: () => L("core.remote.timeout"),
  "too-large": () => L("core.remote.tooLarge"),
  unreachable: () => L("core.remote.unreachable"),
  untrusted: () => L("core.companySignIn.notProvider"),
};

const typed = (value: unknown, longest: number): string | undefined => {
  const text = typeof value === "string" ? value.trim() : "";
  return text.length <= longest && /^[ -~]+$/u.test(text) ? text : undefined;
};

const sameDevice = (one: MyDevice, two: MyDevice | undefined): boolean =>
  one.personId === two?.personId && one.device === two.device;

async function connected(c: PoolClient): Promise<Row | undefined> {
  const { rows } = await c.query<Row>(
    "SELECT issuer, client_id, sealed, connected_at FROM company_sign_in"
  );
  return rows[0];
}

// The same provider as when they left: another one, or none, takes nothing.
const stillThere = (
  row: Row | undefined,
  then: { clientId: string; issuer: string }
): row is Row => row?.issuer === then.issuer && row.client_id === then.clientId;

const named = (account: string | undefined): { account?: string } =>
  account === undefined ? {} : { account };

async function ownerOf(c: PoolClient, actorId: string): Promise<string> {
  const actor = await actorOf(c, actorId);
  return actor.role === "owner" ? actor.id : refuse("owner-only");
}

// From now on this account opens this person's. The caller holds the
// administration lock and knows it is nobody else's.
async function keepCompanyAccount(
  c: PoolClient,
  personId: string,
  p: { account?: string; issuer: string; now: number; subject: string }
): Promise<void> {
  await c.query(
    `INSERT INTO company_accounts (person_id, issuer, subject, account, linked_at) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (person_id) DO UPDATE SET issuer = $2, subject = $3, account = $4, linked_at = $5`,
    [personId, p.issuer, p.subject, p.account ?? null, p.now]
  );
  await audit(c, {
    actor: personId,
    at: p.now,
    kind: "person.company_linked",
    target: personId,
  });
}

// What keeps another yes from opening: it does just after the one that linked
// the account, by this server's clock whichever way it was set since, and few
// times. Those that come together wait here for each other, and each then counts
// the keys of the ones before it. The caller shares the administration lock.
async function secondClick(
  c: PoolClient,
  personId: string,
  now: number
): Promise<NotAgain | undefined> {
  const { rows } = await c.query<{ linked_at: string }>(
    "SELECT linked_at FROM company_accounts WHERE person_id = $1 FOR NO KEY UPDATE",
    [personId]
  );
  const [account] = rows;
  if (!account) {
    return "stale";
  }
  const linked = Number(account.linked_at);
  if (Math.abs(now - linked) >= SECOND_CLICK_MS) {
    return "enough";
  }
  // Those made on either side of that yes: the clock may have been set back.
  const made = await c.query<{ n: string }>(
    "SELECT count(*) AS n FROM person_keys WHERE person_id = $1 AND created_at > $2",
    [personId, linked - SECOND_CLICK_MS]
  );
  return Number(made.rows[0]?.n) < MOST_KEYS ? undefined : "enough";
}

export class PostgresCompanySignIn {
  private readonly callback: string;
  private readonly people: PostgresPeople;
  private readonly pool: Pool;
  private readonly providers: OidcProviders;
  private readonly sealer: Sealer;

  // `callback`: the one address the provider sends people back to.
  constructor(
    pool: Pool,
    o: {
      callback: string;
      people: PostgresPeople;
      providers: OidcProviders;
      sealer: Sealer;
    }
  ) {
    this.callback = o.callback;
    this.people = o.people;
    this.pool = pool;
    this.providers = o.providers;
    this.sealer = o.sealer;
  }

  // ---------- the owner's ----------

  async settings(actorId: string): Promise<CompanySignIn> {
    return await transaction(this.pool, async (c) => {
      await ownerOf(c, actorId);
      const row = await connected(c);
      if (!row) {
        return { callback: this.callback };
      }
      const { rows } = await c.query<{ n: string }>(
        "SELECT count(*) AS n FROM company_accounts a JOIN people p ON p.id = a.person_id WHERE p.active"
      );
      return {
        callback: this.callback,
        connected: {
          at: Number(row.connected_at),
          clientId: row.client_id,
          hasSecret: row.sealed !== null,
          issuer: row.issuer,
          linked: Number(rows[0]?.n ?? 0),
        },
      };
    });
  }

  // The provider is asked who it is before anything is kept. Without a secret
  // typed, the one kept stays, but only for the same provider and id: it is
  // never sent anywhere else. An empty one says there is none. The accounts
  // linked end with the provider and with the id: some providers know each
  // person by another subject in each application.
  async connect(
    actorId: string,
    p: { clientId: unknown; clientSecret?: unknown; issuer: unknown },
    now = Date.now()
  ): Promise<void> {
    await transaction(this.pool, async (c) => {
      await ownerOf(c, actorId);
    });
    const asked = typedIssuer(p.issuer);
    if (asked === undefined) {
      throw new Refusal(L("core.remote.addressInvalid"));
    }
    const clientId = typed(p.clientId, COMPANY_LIMITS.clientId);
    const clientSecret =
      p.clientSecret === undefined || p.clientSecret === ""
        ? p.clientSecret
        : typed(p.clientSecret, COMPANY_LIMITS.secret);
    if (
      clientId === undefined ||
      (clientSecret === undefined && p.clientSecret !== undefined)
    ) {
      throw new Refusal(L("core.remote.appInvalid"));
    }
    const { issuer } = await this.asked(asked);
    await transaction(this.pool, async (c) => {
      await lockAdministration(c);
      const actor = await ownerOf(c, actorId);
      const before = await connected(c);
      const same = stillThere(before, { clientId, issuer });
      let sealed: string | null = null;
      if (clientSecret === undefined && before && before.sealed !== null) {
        if (!same) {
          throw new Refusal(L("core.companySignIn.typeSecret"));
        }
        ({ sealed } = before);
      } else if (clientSecret !== undefined && clientSecret !== "") {
        sealed = this.sealer.seal(["client", issuer, clientId], clientSecret);
      }
      if (before && !same) {
        await c.query("DELETE FROM company_accounts");
      }
      await c.query(
        `INSERT INTO company_sign_in (issuer, client_id, sealed, connected_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (singleton) DO UPDATE SET issuer = $1, client_id = $2, sealed = $3, connected_at = $4`,
        [issuer, clientId, sealed, now]
      );
      await audit(c, {
        actor,
        at: now,
        detail: { issuer },
        kind: "company.connected",
        target: "company",
      });
    });
  }

  // The accounts linked there open nothing from this commit on. The devices
  // already signed in stay: a person is taken out by suspending them.
  async disconnect(actorId: string, now = Date.now()): Promise<void> {
    await transaction(this.pool, async (c) => {
      await lockAdministration(c);
      const actor = await ownerOf(c, actorId);
      await c.query("DELETE FROM company_accounts");
      const { rowCount } = await c.query("DELETE FROM company_sign_in");
      if (rowCount !== 0) {
        await audit(c, {
          actor,
          at: now,
          kind: "company.disconnected",
          target: "company",
        });
      }
    });
  }

  // ---------- a person's own ----------

  async offered(): Promise<boolean> {
    const { rowCount } = await this.pool.query("SELECT 1 FROM company_sign_in");
    return rowCount === 1;
  }

  async mine(personId: string): Promise<MyCompanyAccount> {
    const { rows } = await this.pool.query<{
      account: string | null;
      linked_at: string | null;
    }>(
      `SELECT a.account, a.linked_at FROM company_sign_in s
        LEFT JOIN company_accounts a ON a.issuer = s.issuer AND a.person_id = $1`,
      [personId]
    );
    const [row] = rows;
    if (!row) {
      return { offered: false };
    }
    return row.linked_at === null
      ? { offered: true }
      : {
          linked: {
            at: Number(row.linked_at),
            ...(row.account === null ? {} : { account: row.account }),
          },
          offered: true,
        };
  }

  // What the way to the provider takes to start linking. Only a page of theirs
  // reads it, so another site can't start it in their browser.
  ticket(me: MyDevice, now = Date.now()): string {
    return this.keep(["ticket", me.personId, me.device], {}, now + TICKET_MS);
  }

  async unlink(personId: string, now = Date.now()): Promise<void> {
    await transaction(this.pool, async (c) => {
      await shareAdministration(c);
      const actor = await actorOf(c, personId);
      if (await forgetCompanyAccount(c, actor.id)) {
        await audit(c, {
          actor: actor.id,
          at: now,
          kind: "person.company_unlinked",
          target: actor.id,
        });
      }
    });
  }

  // ---------- there and back ----------

  // Where the provider's page is for this browser, and what the browser keeps
  // until it is back. An invite is not looked at yet: whoever makes codes up
  // learns nothing here, and has to come back as someone first.
  async leave(why: Leaving, now = Date.now()): Promise<Left> {
    const link = why && "ticket" in why ? why : undefined;
    if (
      link &&
      !this.read(["ticket", link.me.personId, link.me.device], link.ticket, now)
    ) {
      return { status: "stale" };
    }
    const row = await transaction(this.pool, connected);
    if (!row) {
      return { status: "off" };
    }
    const client = this.clientOf(row);
    try {
      const { departure, url } = await this.providers.pageFor(
        client,
        this.callback
      );
      const visit: Visit = {
        at: now,
        clientId: client.clientId,
        departure,
        issuer: client.issuer,
        ...(link ? { link: link.me } : {}),
        ...(why && "invite" in why
          ? { invite: hashSecret(why.invite.slice(0, LONGEST_CODE)) }
          : {}),
      };
      return {
        status: "go",
        url,
        visit: this.keep(["visit"], visit, now + VISIT_MS),
      };
    } catch (error) {
      return PostgresCompanySignIn.failed(error);
    }
  }

  // `visit`: what this browser kept. `me`: who is signed in on it now. Nothing
  // is asked of the provider for a visit this browser didn't start.
  async back(
    o: {
      label: string;
      me: MyDevice | undefined;
      said: Said;
      visit: string | undefined;
    },
    now = Date.now()
  ): Promise<CameBack> {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- sealed by leave() above, as a Visit
    const visit = this.read(["visit"], o.visit, now) as Visit | undefined;
    if (!visit || o.said.state !== visit.departure.state) {
      return { status: "stale" };
    }
    const row = await transaction(this.pool, connected);
    if (!stillThere(row, visit)) {
      return { status: "stale" };
    }
    if (visit.link && !sameDevice(visit.link, o.me)) {
      return { status: "elsewhere" };
    }
    if (o.said.error !== null) {
      const problem = sentBack(o.said.error);
      return problem === undefined
        ? { status: "denied" }
        : { problem, status: "failed" };
    }
    try {
      const { account, email, name, subject } = await this.providers.whoCame(
        this.clientOf(row),
        {
          code: o.said.code,
          departure: visit.departure,
          issuer: o.said.issuer,
          redirectUri: this.callback,
        }
      );
      const proof: Proof = {
        clientId: visit.clientId,
        issuer: visit.issuer,
        subject,
        ...named(account),
      };
      if (visit.link) {
        return {
          proof: this.keep(
            ["proof", visit.link.personId, visit.link.device],
            proof,
            now + VISIT_MS
          ),
          status: "confirm",
          ...named(account),
        };
      }
      const came = await this.enter(proof, {
        at: visit.at,
        label: o.label,
        now,
      });
      if (came.status === "in") {
        return came;
      }
      const arrival: Arrival = {
        ...proof,
        at: visit.at,
        ...(email === undefined ? {} : { email }),
        ...(visit.invite === undefined ? {} : { invite: visit.invite }),
      };
      return await this.welcome(arrival, name, now);
    } catch (error) {
      return PostgresCompanySignIn.failed(error);
    }
  }

  // The person saw which account came back and said yes, on the same device.
  // Whoever is signed in at the provider on a borrowed browser is not always
  // who is signed in here.
  async confirm(
    me: MyDevice,
    proved: unknown,
    now = Date.now()
  ): Promise<Linked> {
    const place = ["proof", me.personId, me.device];
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- sealed by back() above, as a Proof
    const proof = this.read(place, proved, now) as Proof | undefined;
    if (!proof) {
      return { status: "stale" };
    }
    return await transaction<Linked>(this.pool, async (c) => {
      await lockAdministration(c);
      const actor = await actorOf(c, me.personId);
      if (!stillThere(await connected(c), proof)) {
        return { status: "stale" };
      }
      const { rows } = await c.query<{ person_id: string }>(
        "SELECT person_id FROM company_accounts WHERE issuer = $1 AND subject = $2",
        [proof.issuer, proof.subject]
      );
      const [holder] = rows;
      if (holder && holder.person_id !== actor.id) {
        return { status: "taken" };
      }
      await keepCompanyAccount(c, actor.id, { ...proof, now });
      return { status: "linked", ...named(proof.account) };
    });
  }

  // Someone new said their name, on the browser that came back from the
  // provider: they come in by the invite, as by its link or a code by email, and
  // their account there is linked in the same transaction. Everything the page
  // was shown for is looked at again: it may have been open for half an hour. An
  // invite it didn't show is never accepted: they see that one first.
  async join(
    p: {
      about?: string | undefined;
      label: string;
      lang: Lang;
      name: string;
      proof: unknown;
      secret: string | undefined;
    },
    now = Date.now()
  ): Promise<Joined> {
    const { secret } = p;
    if (secret === undefined) {
      return { status: "stale" };
    }
    const place = ["invited", secret];
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- sealed by pageFor() below, as a Shown
    const arrival = this.read(place, p.proof, now) as Shown | undefined;
    if (!arrival) {
      return { status: "stale" };
    }
    const seen: {
      info: InviteInfo;
      other?: string;
      refused?: NoInvite | "stale";
    } = { info: {} };
    const joined = await this.people.accept(
      async (c) => {
        const invite = stillThere(await connected(c), arrival)
          ? await inviteFor(c, arrival, now, true)
          : "stale";
        if (typeof invite === "string") {
          seen.refused = invite;
          return null;
        }
        seen.info = await this.people.infoOf(c, invite);
        if (invite.hash !== arrival.shown) {
          seen.other = invite.hash;
          return null;
        }
        return {
          came: async (personId) => {
            await keepCompanyAccount(c, personId, { ...arrival, now });
          },
          invite,
          // The address whoever invited wrote and the provider vouched for is
          // theirs, as after a code sent to it: no other invite for it stays
          // open, and none brings them back once they are suspended or removed.
          ...(invite.email === null ? {} : { email: invite.email }),
        };
      },
      p.name,
      now,
      { about: p.about, label: p.label, lang: p.lang }
    );
    if ("key" in joined) {
      return { key: joined.key, status: "in" };
    }
    if (seen.other !== undefined) {
      return {
        info: seen.info,
        proof: this.pageFor(secret, { ...arrival, shown: seen.other }),
        status: "changed",
        ...named(arrival.account),
      };
    }
    if (seen.refused === undefined) {
      return {
        error: joined.error,
        info: seen.info,
        status: "again",
        ...named(arrival.account),
      };
    }
    // This same account may have come in just now, in another tab or on a second
    // click. Later than that, the way in is the provider's page, as on any day.
    const came = await this.enter(arrival, {
      again: true,
      at: arrival.at,
      label: p.label,
      now,
    });
    return came.status === "stranger" ? { status: seen.refused } : came;
  }

  // Nobody the account opens for: whether an invite does, for the person to say
  // their name and accept it. Nothing is written until they do.
  private async welcome(
    arrival: Arrival,
    name: string | undefined,
    now: number
  ): Promise<CameBack> {
    return await transaction<CameBack>(this.pool, async (c) => {
      const invite = await inviteFor(c, arrival, now);
      if (typeof invite === "string") {
        if (arrival.invite === undefined) {
          return { status: "stranger" };
        }
        return { status: invite };
      }
      const secret = randomBytes(32).toString("base64url");
      return {
        info: await this.people.infoOf(c, invite),
        proof: this.pageFor(secret, {
          ...arrival,
          shown: invite.hash,
          until: now + JOIN_MS,
        }),
        secret,
        status: "join",
        ...named(arrival.account),
        ...(name === undefined ? {} : { name }),
      };
    });
  }

  // What the page that asks for the name holds, good only with its cookie. A new
  // name for the place: a page from before it said its invite starts again.
  private pageFor(secret: string, what: Shown): string {
    return this.keep(["invited", secret], what, what.until);
  }

  // A key for whoever linked this account, if they may come in now. The person
  // is held until it is written, as with a code by email: a suspension under
  // way ends first and wins, and one that comes after takes the key with the
  // others. An account reactivated since they left takes only a newer visit.
  // `again`: for whoever didn't come straight from the provider.
  private async enter(
    proof: Proof,
    o: { again?: boolean; at: number; label: string; now: number }
  ): Promise<Entered> {
    return await transaction<Entered>(this.pool, async (c) => {
      await shareAdministration(c);
      const { rows } = await c.query<{ id: string }>(
        `SELECT p.id FROM company_accounts a
          JOIN company_sign_in s ON s.issuer = a.issuer
          JOIN people p ON p.id = a.person_id
         WHERE a.issuer = $1 AND a.subject = $2 AND s.client_id = $3
           AND p.active AND ${openSince("$4")} FOR SHARE OF p`,
        [proof.issuer, proof.subject, proof.clientId, o.at]
      );
      const [person] = rows;
      if (!person) {
        return { status: "stranger" };
      }
      const not =
        o.again === true ? await secondClick(c, person.id, o.now) : undefined;
      if (not !== undefined) {
        return { status: not };
      }
      const key = newKey();
      await keepKey(c, key, {
        label: o.label,
        now: o.now,
        personId: person.id,
      });
      return { key, status: "in" };
    });
  }

  // ---------- helpers ----------

  private static failed(error: unknown): {
    problem: OidcProblem;
    status: "failed";
  } {
    const problem = oidcProblem(error);
    if (problem === undefined) {
      throw error;
    }
    return { problem, status: "failed" };
  }

  private async asked(issuer: string): Promise<{ issuer: string }> {
    try {
      return await this.providers.ask(issuer);
    } catch (error) {
      const problem = oidcProblem(error);
      throw problem === undefined ? error : new Refusal(PROBLEMS[problem]());
    }
  }

  // A secret this server can no longer read is sent as none, and the provider
  // says so.
  private clientOf(row: Row): CompanyClient {
    const { client_id: clientId, issuer, sealed } = row;
    const clientSecret =
      sealed === null
        ? undefined
        : this.sealer.open(["client", issuer, clientId], sealed);
    return {
      clientId,
      issuer,
      ...(clientSecret === undefined ? {} : { clientSecret }),
    };
  }

  private keep(place: readonly string[], what: object, until: number): string {
    return this.sealer.seal(place, JSON.stringify({ until, what }));
  }

  private read(
    place: readonly string[],
    sealed: unknown,
    now: number
  ): object | undefined {
    if (typeof sealed !== "string" || sealed.length > LONGEST_SEALED) {
      return undefined;
    }
    const kept: unknown = JSON.parse(this.sealer.open(place, sealed) ?? "null");
    return typeof kept === "object" &&
      kept !== null &&
      "until" in kept &&
      typeof kept.until === "number" &&
      kept.until > now &&
      "what" in kept &&
      typeof kept.what === "object" &&
      kept.what !== null
      ? kept.what
      : undefined;
  }
}
