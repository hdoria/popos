// The subscriptions of an installation (docs/adr/0012): the accounts its owner
// and administrators sign in to, how each stands, and the service that answers
// through one. The sign-in happens between the person, the provider's page and
// the provider's own program (src/core/engines/plan-accounts.ts). A code passes
// through here to that program and is never kept or logged.
import { randomUUID } from "node:crypto";

import { and, asc, count, eq, isNotNull, isNull, ne } from "drizzle-orm";
import type { Pool, PoolClient } from "pg";

import {
  ACCOUNT_NAME,
  isPlanProvider,
  SIGN_IN_CODE,
} from "../../shared/ai-accounts";
import type {
  AiAccount,
  AiAccountOption,
  AiAccountState,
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
import type { PlanAnswer, PlanFailure } from "../engines/plan-round";
import { lockAdministration, refuse } from "./administration";
import {
  administrator,
  defaultIn,
  note,
  putDefault,
} from "./ai-administration";
import type { Unanswered } from "./ai-services";
import { drizzleOn } from "./drizzle";
import type { Tx } from "./drizzle";
import { Refusal } from "./refusal";
import { agents, aiAccounts } from "./schema";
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

async function accountOf(db: Tx, id: string): Promise<Row | undefined> {
  const [row] = await db.select().from(aiAccounts).where(eq(aiAccounts.id, id));
  return row;
}

const known = async (db: Tx, id: string): Promise<Row> =>
  (await accountOf(db, id)) ?? refuse("changed");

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
  // Who started the last sign-in of each account. It is theirs until it ends.
  private readonly starters = new Map<string, string>();

  constructor(pool: Pool, o: AiAccountsOptions) {
    this.pool = pool;
    this.programs = o.programs;
    this.o = o;
  }

  // ---------- answering ----------

  async resolve(
    db: Tx,
    choice: AiChoice & { account: string }
  ): Promise<AgentService | Unanswered> {
    const row = await accountOf(db, choice.account);
    if (row === undefined || row.provider !== choice.provider) {
      return "provider-unavailable";
    }
    if (row.status === "signed-out") {
      return "signed-out";
    }
    const service = planService(choice, {
      answer: async (round, signal) =>
        await this.programs.answer(row, round, signal),
      answered: async (answer) => {
        await this.answered(row, answer);
      },
    });
    return service ?? "provider-unavailable";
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

  async list(db: Tx): Promise<AiAccount[]> {
    const rows = await db
      .select()
      .from(aiAccounts)
      .orderBy(asc(aiAccounts.createdAt), asc(aiAccounts.id));
    const using = await db
      .select({ account: agents.aiAccount, agents: count() })
      .from(agents)
      .where(and(isNull(agents.archivedAt), isNotNull(agents.aiAccount)))
      .groupBy(agents.aiAccount);
    return rows.map((row) => {
      const state = stateOf(row);
      const signIn = this.programs.signInNow(row.id);
      return {
        agents: using.find((u) => u.account === row.id)?.agents ?? 0,
        id: row.id,
        name: row.name,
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

  async options(db: Tx): Promise<AiAccountOption[]> {
    const rows = await this.list(db);
    // One nobody ever signed in to is not there to pick.
    return rows
      .filter((a) => a.signedInAt !== undefined)
      .map(({ id, name, provider, state }) => ({ id, name, provider, state }));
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
    await this.change(actorId, async (_c, db) => {
      const made = await db
        .insert(aiAccounts)
        .values({ createdAt: now, id, name, provider })
        .onConflictDoNothing()
        .returning({ id: aiAccounts.id });
      if (made.length === 0) {
        throw new Refusal(L("core.ai.accountNameTaken", { name }));
      }
    });
    return { id, signIn: this.start(actorId, { id, provider }) };
  }

  // Another sign-in to an account there is. What it has goes on answering until
  // the new one is finished. Never in place of one someone else has under way.
  async signIn(actorId: string, id: string): Promise<AiSignIn> {
    const account = await this.look(actorId, id);
    const now = this.programs.signInNow(id);
    if (
      this.programs.finishing(id) !== undefined ||
      (now !== undefined &&
        now.state !== "failed" &&
        now.state !== "done" &&
        this.starters.get(id) !== actorId)
    ) {
      throw new Refusal(L("core.ai.accountBusy"));
    }
    return this.start(actorId, account);
  }

  // What is made is kept as asked for by whoever started it, now.
  private start(actorId: string, account: PlanAccount): AiSignIn {
    const askedAt = Date.now();
    this.starters.set(account.id, actorId);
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

  // Of this very attempt, which only whoever started it knows.
  async signInNow(
    actorId: string,
    { attempt, id }: AttemptOf
  ): Promise<AiSignIn | null> {
    await this.look(actorId, id);
    const now = this.programs.signInNow(id);
    return now?.attempt === attempt ? now : null;
  }

  // The code the provider's page gave, and the plan it signed in to.
  async finish(
    actorId: string,
    p: AttemptOf & { code: string }
  ): Promise<SignedIn> {
    await this.look(actorId, p.id);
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
      actorId,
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
      },
      askedAt
    );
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
    await this.change(actorId, async (_c, db) => {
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

  // Signs out and forgets the account. What used it keeps naming it, and stops.
  async remove(actorId: string, id: string, now = Date.now()): Promise<void> {
    const account = await this.look(actorId, id);
    await this.change(actorId, async (c, db) => {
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

  private async look(actorId: string, id: string): Promise<PlanAccount> {
    return await transaction(this.pool, async (c) => {
      await administrator(c, actorId);
      const { provider } = await known(drizzleOn(c), id);
      return { id, provider };
    });
  }

  private async change(actorId: string, apply: Change): Promise<void> {
    await this.record(actorId, apply);
    await this.o.reload();
  }

  private async record(
    actorId: string,
    apply: Change,
    askedAt?: number
  ): Promise<void> {
    await transaction(this.pool, async (c) => {
      await lockAdministration(c);
      await administrator(c, actorId, askedAt);
      await apply(c, drizzleOn(c));
    });
  }
}

// The accounts there are, for the program's folders at the server's start.
export async function planAccounts(
  pool: Pool
): Promise<Pick<Row, "id" | "provider" | "signedInAt">[]> {
  return await transaction(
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
}

export async function anyAccount(db: Tx): Promise<boolean> {
  const [row] = await db
    .select({ id: aiAccounts.id })
    .from(aiAccounts)
    .where(isNotNull(aiAccounts.signedInAt))
    .limit(1);
  return row !== undefined;
}
