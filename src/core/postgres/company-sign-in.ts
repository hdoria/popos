// Signing in with the company's account (docs/adr/0014): the provider the owner
// connects, the accounts people link to themselves and who each one lets in.
//
// An account opens only the person who linked it, already signed in here. The
// provider's word for an email never links or finds anyone: some let people
// write any address in their profile.
//
// What a browser carries on its way there and back is sealed by this server and
// kept nowhere, so a stranger who starts a thousand visits fills no table.
import type { Pool, PoolClient } from "pg";

import { COMPANY_LIMITS } from "../../shared/company-sign-in";
import type {
  CompanySignIn,
  MyCompanyAccount,
} from "../../shared/company-sign-in";
import { L } from "../../shared/lang";
import { oidcProblem, sentBack } from "../oidc/problem";
import type { OidcProblem } from "../oidc/problem";
import { typedIssuer } from "../oidc/provider";
import type { CompanyClient, Departure, OidcProviders } from "../oidc/provider";
import { newKey } from "../people-rules";
import { INTERNAL_ENV } from "../remote-mcp/reach";
import {
  actorOf,
  audit,
  lockAdministration,
  refuse,
  shareAdministration,
} from "./administration";
import { forgetCompanyAccount } from "./company-accounts";
import { keepKey } from "./device-keys";
import type { MyDevice } from "./my-email";
import { openSince } from "./person-suspension";
import { Refusal } from "./refusal";
import type { Sealer } from "./sealing";
import { transaction } from "./transaction";

// How long a page here may take to send its person to the provider.
const TICKET_MS = 2 * 60_000;
// How long they may take there, and to say yes back here.
const VISIT_MS = 10 * 60_000;
const LONGEST_SEALED = 6000;

interface Row {
  client_id: string;
  connected_at: string;
  issuer: string;
  sealed: string | null;
}

// A browser on its way to the provider and back. `link`: to link the account
// that comes back to the person signed in on that device, not to sign in.
interface Visit {
  at: number;
  clientId: string;
  departure: Departure;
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

export type Left =
  | { status: "failed"; problem: OidcProblem }
  | { status: "go"; url: string; visit: string }
  // off: no provider is connected. stale: too late, or not from this device.
  | { status: "off" | "stale" };

// `elsewhere`: the person who started linking isn't the one signed in now.
// `stranger`: nobody here linked that account, or they may not come in now.
export type CameBack =
  | { account?: string; proof: string; status: "confirm" }
  | { key: string; status: "in" }
  | { problem: OidcProblem; status: "failed" }
  | { status: "denied" | "elsewhere" | "stale" | "stranger" };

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

async function ownerOf(c: PoolClient, actorId: string): Promise<string> {
  const actor = await actorOf(c, actorId);
  return actor.role === "owner" ? actor.id : refuse("owner-only");
}

export class PostgresCompanySignIn {
  private readonly callback: string;
  private readonly pool: Pool;
  private readonly providers: OidcProviders;
  private readonly sealer: Sealer;

  // `callback`: the one address the provider sends people back to.
  constructor(
    pool: Pool,
    o: { callback: string; providers: OidcProviders; sealer: Sealer }
  ) {
    this.callback = o.callback;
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
  // until it is back.
  async leave(
    link: { me: MyDevice; ticket: unknown } | undefined,
    now = Date.now()
  ): Promise<Left> {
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
      const { account, subject } = await this.providers.whoCame(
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
        ...(account === undefined ? {} : { account }),
      };
      return visit.link
        ? {
            proof: this.keep(
              ["proof", visit.link.personId, visit.link.device],
              proof,
              now + VISIT_MS
            ),
            status: "confirm",
            ...(account === undefined ? {} : { account }),
          }
        : await this.enter(proof, { at: visit.at, label: o.label, now });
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
      await c.query(
        `INSERT INTO company_accounts (person_id, issuer, subject, account, linked_at) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (person_id) DO UPDATE SET issuer = $2, subject = $3, account = $4, linked_at = $5`,
        [actor.id, proof.issuer, proof.subject, proof.account ?? null, now]
      );
      await audit(c, {
        actor: actor.id,
        at: now,
        kind: "person.company_linked",
        target: actor.id,
      });
      return {
        status: "linked",
        ...(proof.account === undefined ? {} : { account: proof.account }),
      };
    });
  }

  // A key for whoever linked this account, if they may come in now. The person
  // is held until it is written, as with a code by email: a suspension under
  // way ends first and wins, and one that comes after takes the key with the
  // others. An account reactivated since they left takes only a newer visit.
  private async enter(
    proof: Proof,
    o: { at: number; label: string; now: number }
  ): Promise<CameBack> {
    return await transaction<CameBack>(this.pool, async (c) => {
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
