// The subscriptions of an installation (docs/adr/0012): the accounts its owner
// and administrators sign in to, how each stands, whom it answers, and the
// service that answers through one. An account is the person's who signed in to
// it: only they sign in to it again or let it answer anyone else, and it answers
// nobody once they are gone. The sign-in happens between the person, the provider's page and
// the provider's own program (src/core/engines/plan-accounts.ts). A code passes
// through here to that program and is never kept or logged.
import { randomUUID } from "node:crypto";

import {
  and,
  asc,
  count,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  sql,
} from "drizzle-orm";
import type { Pool, PoolClient } from "pg";

import {
  ACCOUNT_NAME,
  isAiAudience,
  isPlanProvider,
  SIGN_IN_CODE,
} from "../../shared/ai-accounts";
import type {
  AiAccount,
  AiAccountOption,
  AiAccountState,
  AiAudience,
  AiSignIn,
} from "../../shared/ai-accounts";
import { modelsOf } from "../../shared/ai-providers";
import type { AiChoice } from "../../shared/ai-providers";
import { L } from "../../shared/lang";
import { planService } from "../ai/plan-service";
import type { AgentService } from "../ai/service";
import type { PlanAccount, PlanAccounts } from "../engines/plan-accounts";
import { UnsettledError } from "../engines/plan-program";
import type { SignedIn } from "../engines/plan-program";
import { UNASKED } from "../engines/plan-round";
import type { PlanAnswer, PlanFailure, PlanRound } from "../engines/plan-round";
import { isAdmin } from "../policy-people";
import { lockAdministration, refuse } from "./administration";
import { presentPerson } from "./agents";
import {
  administrator,
  defaultIn,
  note,
  putDefault,
} from "./ai-administration";
import type { AskedBy, Unanswered } from "./ai-services";
import { drizzleOn } from "./drizzle";
import type { Tx } from "./drizzle";
import { Refusal } from "./refusal";
import { agents, aiAccounts, people } from "./schema";
import { transaction } from "./transaction";

export type PlanPrograms = Pick<
  PlanAccounts,
  "answer" | "cancel" | "code" | "finishing" | "remove" | "signIn" | "signInNow"
>;

type Row = typeof aiAccounts.$inferSelect;
interface AttemptOf {
  attempt: string;
  id: string;
}
type Change = (c: PoolClient, db: Tx) => Promise<void>;

// A call under way, and whom it is for.
interface Call {
  account: string;
  askedBy: AskedBy;
  // What it ends with once stopped.
  over: PlanAnswer;
  // Its program had a yes to send it.
  sent: boolean;
  stop: AbortController;
}

const PRIVATE: PlanAnswer = { ok: false, reason: "private" };

// A sign-in, by the account it is to and who makes it.
interface SigningIn {
  account: string;
  actorId: string;
}

// What a failure says of the account. The others say nothing of it.
const TELLS: Partial<Record<PlanFailure, AiAccountState>> = {
  limit: "limited",
  "signed-out": "signed-out",
};

function stateOf(row: Row, now = Date.now()): AiAccountState {
  const renewed = row.limitedUntil !== null && row.limitedUntil <= now;
  return row.status === "limited" && renewed ? "ready" : row.status;
}

function nameOf(v: unknown): string {
  const name = typeof v === "string" ? v.trim().replaceAll(/\s+/gu, " ") : "";
  if (name === "" || name.length > ACCOUNT_NAME.max || /\p{Cc}/u.test(name)) {
    throw new Refusal(L("core.ai.accountName", { max: ACCOUNT_NAME.max }));
  }
  return name;
}

const elsewhere = (): Refusal => new Refusal(L("core.ai.signInElsewhere"));

// The page tries another name on its code alone, in any language.
const nameTaken = (name: string): Refusal =>
  new Refusal(L("core.ai.accountNameTaken", { name }), "name-taken");

async function accountOf(db: Tx, id: string): Promise<Row | undefined> {
  const [row] = await db.select().from(aiAccounts).where(eq(aiAccounts.id, id));
  return row;
}

const known = async (db: Tx, id: string): Promise<Row> =>
  (await accountOf(db, id)) ?? refuse("changed");

type Owner = Pick<
  typeof people.$inferSelect,
  "active" | "id" | "name" | "role"
>;

// Whom it answers now. Everyone only while its owner runs the installation,
// even had their demotion left it so (narrowAccountsOf).
function answersOf(row: Row, owner: Owner | undefined): AiAccount["answers"] {
  if (owner?.active !== true) {
    return "nobody";
  }
  return row.audience === "everyone" && isAdmin(owner) ? "everyone" : "owner";
}

async function ownerOf(db: Tx, row: Row): Promise<Owner | undefined> {
  const [owner] = await db
    .select({
      active: people.active,
      id: people.id,
      name: people.name,
      role: people.role,
    })
    .from(people)
    .where(eq(people.id, row.owner));
  return owner;
}

async function answers(db: Tx, row: Row, askedBy: AskedBy): Promise<boolean> {
  const whom = answersOf(row, await ownerOf(db, row));
  return (
    whom === "everyone" ||
    (whom === "owner" && askedBy.every((id) => id === row.owner))
  );
}

// To see it, restrict it and remove it: whoever runs the installation, and its
// own person whatever their role.
async function reach(
  c: PoolClient,
  db: Tx,
  actorId: string,
  id: string
): Promise<Row> {
  const row = await accountOf(db, id);
  const here = await presentPerson(c, actorId);
  if (here === undefined || row?.owner !== actorId) {
    await administrator(c, actorId);
  }
  return row ?? refuse("changed");
}

const reaching =
  (actorId: string, id: string): Change =>
  async (c, db) => {
    await reach(c, db, actorId, id);
  };

// To sign in to it and let it answer everyone: its person alone, while they run
// the installation.
async function own(
  c: PoolClient,
  db: Tx,
  actorId: string,
  id: string
): Promise<Row> {
  await administrator(c, actorId);
  const row = await known(db, id);
  if (row.owner !== actorId) {
    throw new Refusal(L("core.ai.accountNotYours"));
  }
  return row;
}

// Whether an agent may be given this account: someone signed in to it once.
export async function offersAccount(
  db: Tx,
  choice: AiChoice
): Promise<boolean> {
  const row = await accountOf(db, choice.account ?? "");
  return row?.provider === choice.provider && row.signedInAt !== null;
}

interface AiAccountsOptions {
  programs: PlanPrograms;
  // An account changed on its own: its plan's limit, signed out, or a sign-in
  // that ended.
  changed?: (() => void) | undefined;
  // Whether the server's own settings answer by default: then no account takes
  // their place on its own.
  ownDefault: boolean;
  // After a change here, whether anything answers is read again.
  reload: () => Promise<void>;
}

export class PostgresAiAccounts {
  private readonly pool: Pool;
  private readonly programs: PlanPrograms;
  private readonly o: AiAccountsOptions;
  private readonly calls = new Set<Call>();
  // The last sign-in started, and the one that starts once its new account is
  // written.
  private last: SigningIn | undefined;
  private next: SigningIn | undefined;

  constructor(pool: Pool, o: AiAccountsOptions) {
    this.pool = pool;
    this.programs = o.programs;
    this.o = o;
  }

  // ---------- answering ----------

  async resolve(
    db: Tx,
    choice: AiChoice & { account: string },
    askedBy: AskedBy
  ): Promise<AgentService | Unanswered> {
    const row = await accountOf(db, choice.account);
    if (row === undefined || row.provider !== choice.provider) {
      return "provider-unavailable";
    }
    // Before how it stands, which is not for them to know.
    if (!(await answers(db, row, askedBy))) {
      return "account-private";
    }
    if (row.status === "signed-out") {
      return "signed-out";
    }
    const service = planService(choice, {
      answer: async (round, signal) =>
        await this.answer(row, { askedBy, round, signal }),
      answered: async (answer) => {
        await this.answered(row, answer);
      },
    });
    return service ?? "provider-unavailable";
  }

  // One call, for as long as the account answers whoever it is for.
  private async answer(
    row: Row,
    o: { askedBy: AskedBy; round: PlanRound; signal: AbortSignal }
  ): Promise<PlanAnswer> {
    const stop = new AbortController();
    const call: Call = {
      account: row.id,
      askedBy: o.askedBy,
      over: PRIVATE,
      sent: false,
      stop,
    };
    // Read again after the call waited for its turn, however it was changed.
    const still = async (): Promise<boolean> => {
      if (!(await o.round.still())) {
        return false;
      }
      await this.recheck([call]);
      const may = !stop.signal.aborted && !o.signal.aborted;
      call.sent ||= may;
      return may;
    };
    this.calls.add(call);
    try {
      // From here on a change ends it (follow). One made since it was asked is
      // read now.
      await this.recheck([call]);
      const answer = stop.signal.aborted
        ? call.over
        : await this.programs.answer(
            row,
            { ...o.round, still },
            AbortSignal.any([o.signal, stop.signal])
          );
      const ended = stop.signal.aborted ? call.over : answer;
      return ended.ok || call.sent ? ended : { ...ended, unsent: true };
    } finally {
      this.calls.delete(call);
    }
  }

  // Ends the calls whose account no longer answers whoever they are for, and
  // all of them when that can't be read: those may be asked again. Never
  // rejects.
  private async recheck(calls: readonly Call[]): Promise<void> {
    const over = async (db: Tx): Promise<Call[]> => {
      const found: Call[] = [];
      for (const call of calls) {
        // oxlint-disable-next-line no-await-in-loop -- one connection, one question at a time
        const row = await accountOf(db, call.account);
        // oxlint-disable-next-line no-await-in-loop -- as above
        if (row === undefined || !(await answers(db, row, call.askedBy))) {
          found.push(call);
        }
      }
      return found;
    };
    let ends = calls;
    try {
      ends = await transaction(
        this.pool,
        async (c) => await over(drizzleOn(c))
      );
    } catch {
      // Nobody can say who may go on, nor that anyone may not.
      for (const call of calls) {
        call.over = UNASKED;
      }
    }
    for (const call of ends) {
      call.stop.abort();
    }
  }

  // After someone's access here changed: what runs for whoever an account no
  // longer answers ends, and the accounts that went with their person are
  // signed out and forgotten. Never rejects.
  async follow(gone: readonly PlanAccount[] = []): Promise<void> {
    await this.recheck([...this.calls]);
    await Promise.allSettled(
      gone.map(async (account) => {
        await this.programs.remove(account);
      })
    );
    if (gone.length > 0) {
      await this.o.reload();
    }
    this.o.changed?.();
  }

  // What an answer says of its account. Never touches a sign-in newer than the
  // one that answered.
  private async answered(row: Row, answer: PlanAnswer): Promise<void> {
    const status = answer.ok ? "ready" : TELLS[answer.reason];
    if (status === undefined) {
      return;
    }
    const values = {
      limitedUntil: (answer.ok ? undefined : answer.until) ?? null,
      status,
      ...(answer.usage === undefined ? {} : { usage: answer.usage }),
    };
    try {
      await transaction(this.pool, async (c) => {
        await drizzleOn(c)
          .update(aiAccounts)
          .set(values)
          .where(
            and(
              eq(aiAccounts.id, row.id),
              eq(aiAccounts.signedInAt, row.signedInAt ?? 0),
              ne(aiAccounts.status, "signed-out")
            )
          );
      });
    } catch {
      // The answer stands. The next one says it again.
      return;
    }
    if (status !== row.status) {
      this.o.changed?.();
    }
  }

  // ---------- reading ----------

  async list(db: Tx, reader: string): Promise<AiAccount[]> {
    const rows = await db
      .select({
        account: aiAccounts,
        owner: {
          active: people.active,
          id: people.id,
          name: people.name,
          role: people.role,
        },
      })
      .from(aiAccounts)
      .innerJoin(people, eq(people.id, aiAccounts.owner))
      .orderBy(asc(aiAccounts.createdAt), asc(aiAccounts.id));
    const using = await db
      .select({ account: agents.aiAccount, agents: count() })
      .from(agents)
      .where(and(isNull(agents.archivedAt), isNotNull(agents.aiAccount)))
      .groupBy(agents.aiAccount);
    return rows.map(({ account: row, owner }) => {
      const state = stateOf(row);
      const signIn = this.programs.signInNow(row.id);
      return {
        agents: using.find((u) => u.account === row.id)?.agents ?? 0,
        answers: answersOf(row, owner),
        id: row.id,
        mine: owner.id === reader,
        name: row.name,
        owner: owner.name,
        provider: row.provider,
        signingIn: signIn?.state === "preparing" || signIn?.state === "waiting",
        state,
        ...(state === "limited" && row.limitedUntil !== null
          ? { until: row.limitedUntil }
          : {}),
        ...(row.plan === null ? {} : { plan: row.plan }),
        ...(row.usage === null ? {} : { usage: row.usage }),
        ...(row.signedInAt === null ? {} : { signedInAt: row.signedInAt }),
      };
    });
  }

  // Someone's own, whatever their role: they can always see, restrict and
  // remove what they signed in to.
  async mine(actorId: string): Promise<AiAccount[]> {
    return await transaction(this.pool, async (c) => {
      if ((await presentPerson(c, actorId)) === undefined) {
        refuse("not-allowed");
      }
      const accounts = await this.list(drizzleOn(c), actorId);
      return accounts.filter((a) => a.mine);
    });
  }

  async options(db: Tx, reader: string): Promise<AiAccountOption[]> {
    const rows = await this.list(db, reader);
    // One nobody ever signed in to is not there to pick.
    return rows
      .filter((a) => a.signedInAt !== undefined)
      .map(({ answers: whom, id, mine, name, provider, state }) => ({
        answers: whom,
        id,
        mine,
        name,
        provider,
        state,
      }));
  }

  // ---------- changing ----------

  // A new account, and the start of its sign-in.
  async connect(
    actorId: string,
    p: { provider: unknown; name: unknown },
    now = Date.now()
  ): Promise<{ id: string; signIn: AiSignIn }> {
    const provider = isPlanProvider(p.provider)
      ? p.provider
      : refuse("invalid");
    const name = nameOf(p.name);
    const id = randomUUID();
    const may = async (c: PoolClient): Promise<void> => {
      await administrator(c, actorId);
    };
    const its = { account: id, actorId };
    try {
      await this.change(may, async (_c, db) => {
        const made = await db
          .insert(aiAccounts)
          .values({ createdAt: now, id, name, owner: actorId, provider })
          .onConflictDoNothing()
          .returning({ id: aiAccounts.id });
        if (made.length === 0) {
          throw nameTaken(name);
        }
        this.makeRoom(its);
        this.next = its;
      });
      return { id, signIn: this.start(actorId, { id, provider }) };
    } finally {
      if (this.next === its) {
        this.next = undefined;
      }
    }
  }

  // One sign-in at a time in the whole server: each is a program beside the
  // calls, for as long as a person takes at the provider's page. One's own
  // gives way, since its page may be long closed. Someone else's doesn't, nor
  // one whose code was given.
  private makeRoom(its: SigningIn): void {
    if (this.next !== undefined) {
      throw elsewhere();
    }
    const { last } = this;
    if (last === undefined || last.account === its.account) {
      return;
    }
    const state = this.programs.signInNow(last.account)?.state;
    if (state !== "preparing" && state !== "waiting") {
      return;
    }
    if (
      last.actorId !== its.actorId ||
      this.programs.finishing(last.account) !== undefined
    ) {
      throw elsewhere();
    }
    this.programs.cancel(last.account);
  }

  // Another sign-in to an account there is. What it has goes on answering until
  // the new one is finished.
  async signIn(actorId: string, id: string): Promise<AiSignIn> {
    const account = await this.own(actorId, id);
    if (this.programs.finishing(id) !== undefined) {
      throw new Refusal(L("core.ai.accountBusy"));
    }
    this.makeRoom({ account: id, actorId });
    return this.start(actorId, account);
  }

  // What is made is kept as asked for by whoever started it, now.
  private start(actorId: string, account: PlanAccount): AiSignIn {
    const askedAt = Date.now();
    this.last = { account: account.id, actorId };
    return this.programs.signIn(account, {
      ended: () => {
        this.o.changed?.();
      },
      keep: async (signed, place) => {
        let placed: number | undefined;
        try {
          await this.keep(actorId, account.id, {
            askedAt,
            place: async (at) => {
              await place(at);
              placed = at;
            },
            signed,
          });
        } catch (error) {
          if (!(await this.stands(actorId, account.id, placed))) {
            throw error;
          }
        }
        try {
          await this.o.reload();
        } catch {
          // It is recorded, and in force: the next change reads it again.
        }
      },
    });
  }

  // Of this very attempt. Its page and code are for the account's person alone:
  // anyone else would sign their own account in to it.
  async signInNow(
    actorId: string,
    { attempt, id }: AttemptOf
  ): Promise<AiSignIn | null> {
    await this.own(actorId, id);
    const now = this.programs.signInNow(id);
    return now?.attempt === attempt ? now : null;
  }

  // The code the provider's page gave, and the plan it signed in to.
  async finish(
    actorId: string,
    p: AttemptOf & { code: string }
  ): Promise<SignedIn> {
    await this.own(actorId, p.id);
    const code = p.code.trim();
    const signed =
      code.length > SIGN_IN_CODE.max
        ? undefined
        : await this.programs.code(p.id, p.attempt, code);
    if (signed === undefined || signed === "unsure") {
      throw new Refusal(
        signed === undefined
          ? L("core.ai.accountCode")
          : L("core.ai.accountUnsure")
      );
    }
    return signed;
  }

  // The first account of an installation where nothing answers by default
  // becomes its default. `askedAt`: since when whoever signed in has to have
  // been here.
  private async keep(
    actorId: string,
    id: string,
    {
      askedAt,
      place,
      signed,
    }: {
      askedAt: number;
      place: (at: number) => Promise<void>;
      signed: SignedIn;
    }
  ): Promise<void> {
    const now = Date.now();
    await this.record(
      async (c) => {
        await administrator(c, actorId, askedAt);
      },
      async (c, db) => {
        const { name, provider, signedInAt } = await known(db, id);
        await db
          .update(aiAccounts)
          .set({
            limitedUntil: null,
            plan: signed.plan ?? null,
            signedInAt: now,
            status: "ready",
            usage: null,
          })
          .where(eq(aiAccounts.id, id));
        await note(
          c,
          actorId,
          signedInAt === null ? "ai.account_connected" : "ai.account_signed_in",
          { at: now, name, provider, target: id }
        );
        if (!this.o.ownDefault && (await defaultIn(db)) === null) {
          const model = modelsOf({ account: id, provider })[0].id;
          await putDefault(db, { account: id, model, provider }, now);
          await note(c, actorId, "ai.default", { at: now, model, provider });
        }
        await place(now);
      }
    );
  }

  // Whom an account answers. Everyone is its person's to say, while they run
  // the installation; that it answers them alone, theirs and any
  // administrator's.
  async setAudience(
    actorId: string,
    p: { id: string; audience: unknown },
    now = Date.now()
  ): Promise<void> {
    const audience: AiAudience = isAiAudience(p.audience)
      ? p.audience
      : refuse("invalid");
    const may: Change = async (c, db) => {
      await (audience === "everyone"
        ? own(c, db, actorId, p.id)
        : reach(c, db, actorId, p.id));
    };
    await this.change(may, async (c, db) => {
      const row = await known(db, p.id);
      if (row.audience === audience) {
        return;
      }
      await db
        .update(aiAccounts)
        .set({ audience })
        .where(eq(aiAccounts.id, p.id));
      const { name, provider } = row;
      await note(c, actorId, "ai.account_audience", {
        at: now,
        audience,
        name,
        provider,
        target: p.id,
      });
    });
    await this.recheck([...this.calls]);
  }

  // Whether a sign-in stands though recording it failed: the database may have
  // recorded it and its answer been lost. `placed`: when it was put in force, if
  // it was. One that doesn't stand, as when whoever made it stopped running the
  // installation meanwhile, leaves the account as it was, and the history says
  // why.
  private async stands(
    actorId: string,
    id: string,
    placed: number | undefined
  ): Promise<boolean> {
    try {
      return await this.recordedAt(actorId, id, placed);
    } catch (error) {
      throw placed === undefined
        ? error
        : new UnsettledError("nothing tells whether it was recorded", {
            cause: error,
          });
    }
  }

  private async recordedAt(
    actorId: string,
    id: string,
    placed: number | undefined
  ): Promise<boolean> {
    return await transaction(this.pool, async (c) => {
      // Whatever was still being recorded ends first.
      await lockAdministration(c);
      const row = await accountOf(drizzleOn(c), id);
      if (placed !== undefined && row?.signedInAt === placed) {
        return true;
      }
      if (row !== undefined) {
        await note(c, actorId, "ai.account_sign_in_undone", {
          at: Date.now(),
          name: row.name,
          provider: row.provider,
          target: id,
        });
      }
      return false;
    });
  }

  // Ends a sign-in under way, when it is this one. An account that never had
  // one goes with it. One whose code was given is past that: it ends as it
  // would, and what it made is kept or undone.
  async cancel(actorId: string, { attempt, id }: AttemptOf): Promise<void> {
    const account = await this.look(actorId, id);
    await this.programs.finishing(id);
    const now = this.programs.signInNow(id);
    if (now !== undefined && now.attempt !== attempt) {
      return;
    }
    this.programs.cancel(id);
    let gone = false;
    await this.change(reaching(actorId, id), async (_c, db) => {
      const deleted = await db
        .delete(aiAccounts)
        .where(and(eq(aiAccounts.id, id), isNull(aiAccounts.signedInAt)))
        .returning({ id: aiAccounts.id });
      gone = deleted.length > 0;
    });
    if (gone) {
      await this.programs.remove(account);
    }
  }

  // Another name, for whoever may remove it. Names are the installation's, so
  // one taken by an account the person can't see is refused all the same.
  async rename(
    actorId: string,
    p: { id: string; name: unknown },
    now = Date.now()
  ): Promise<void> {
    const name = nameOf(p.name);
    await this.record(reaching(actorId, p.id), async (c, db) => {
      const row = await known(db, p.id);
      if (row.name === name) {
        return;
      }
      const [taken] = await db
        .select({ id: aiAccounts.id })
        .from(aiAccounts)
        .where(
          and(
            ne(aiAccounts.id, p.id),
            eq(sql`lower(${aiAccounts.name})`, sql`lower(${name})`)
          )
        );
      if (taken !== undefined) {
        throw nameTaken(name);
      }
      await db.update(aiAccounts).set({ name }).where(eq(aiAccounts.id, p.id));
      if (row.signedInAt !== null) {
        await note(c, actorId, "ai.account_renamed", {
          at: now,
          name,
          provider: row.provider,
          target: p.id,
          was: row.name,
        });
      }
    });
  }

  // Signs out and forgets the account. What used it keeps naming it, and stops.
  async remove(actorId: string, id: string, now = Date.now()): Promise<void> {
    const account = await this.look(actorId, id);
    await this.change(reaching(actorId, id), async (c, db) => {
      const [gone] = await db
        .delete(aiAccounts)
        .where(eq(aiAccounts.id, id))
        .returning();
      if (gone === undefined) {
        refuse("changed");
      } else if (gone.signedInAt !== null) {
        await note(c, actorId, "ai.account_removed", {
          at: now,
          name: gone.name,
          provider: gone.provider,
          target: id,
        });
      }
    });
    await this.programs.remove(account);
  }

  private async look(actorId: string, id: string): Promise<Row> {
    return await transaction(
      this.pool,
      async (c) => await reach(c, drizzleOn(c), actorId, id)
    );
  }

  private async own(actorId: string, id: string): Promise<Row> {
    return await transaction(
      this.pool,
      async (c) => await own(c, drizzleOn(c), actorId, id)
    );
  }

  private async change(may: Change, apply: Change): Promise<void> {
    await this.record(may, apply);
    await this.o.reload();
  }

  // `may` refuses whoever may not, under the same lock.
  private async record(may: Change, apply: Change): Promise<void> {
    await transaction(this.pool, async (c) => {
      const db = drizzleOn(c);
      await lockAdministration(c);
      await may(c, db);
      await apply(c, db);
    });
  }
}

// The accounts there are, for the program's folders at the server's start.
// At the server's start, before anyone asks: the programs are told of every
// account, and one whose sign-in is not there any more asks for another.
export async function openAccounts(
  pool: Pool,
  programs: PlanAccounts
): Promise<void> {
  const accounts = await transaction(
    pool,
    async (c) =>
      await drizzleOn(c)
        .select({
          id: aiAccounts.id,
          provider: aiAccounts.provider,
          signedInAt: aiAccounts.signedInAt,
        })
        .from(aiAccounts)
  );
  const lost = await programs.open(accounts);
  if (lost.length > 0) {
    await transaction(pool, async (c) => {
      await drizzleOn(c)
        .update(aiAccounts)
        .set({ limitedUntil: null, status: "signed-out" })
        .where(inArray(aiAccounts.id, lost));
    });
  }
}

export async function anyAccount(db: Tx): Promise<boolean> {
  const [row] = await db
    .select({ id: aiAccounts.id })
    .from(aiAccounts)
    .where(isNotNull(aiAccounts.signedInAt))
    .limit(1);
  return row !== undefined;
}
