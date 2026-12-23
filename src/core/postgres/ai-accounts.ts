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
  "answer" | "cancel" | "code" | "remove" | "signIn" | "signInNow" | "signOut"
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
  // The accounts whose sign-in was made, or whose code was given, until what
  // came of it is recorded.
  private readonly finishing = new Map<string, Promise<unknown>>();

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
      this.finishing.has(id) ||
      (now !== undefined &&
        now.state !== "failed" &&
        now.state !== "done" &&
        this.starters.get(id) !== actorId)
    ) {
      throw new Refusal(L("core.ai.accountBusy"));
    }
    return this.start(actorId, account);
  }

  // A sign-in finished at the page itself is kept here, as asked for by whoever
  // started it.
  private start(actorId: string, account: PlanAccount): AiSignIn {
    const askedAt = Date.now();
    this.starters.set(account.id, actorId);
    return this.programs.signIn(account, async (signed) => {
      if (signed !== undefined) {
        await this.finishes(
          account.id,
          this.signed(actorId, account, { askedAt, signed })
        );
      }
      this.o.changed?.();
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

  // The code the provider's page gave.
  async finish(
    actorId: string,
    p: AttemptOf & { code: string }
  ): Promise<void> {
    const askedAt = Date.now();
    const account = await this.look(actorId, p.id);
    const code = p.code.trim();
    if (code.length > SIGN_IN_CODE.max || this.finishing.has(p.id)) {
      throw new Refusal(L("core.ai.accountCode"));
    }
    await this.finishes(
      p.id,
      this.give(actorId, account, { askedAt, attempt: p.attempt, code })
    );
  }

  private async finishes(id: string, work: Promise<void>): Promise<void> {
    this.finishing.set(id, Promise.allSettled([work]));
    try {
      await work;
    } finally {
      this.finishing.delete(id);
    }
  }

  private async give(
    actorId: string,
    account: PlanAccount,
    o: { askedAt: number; attempt: string; code: string }
  ): Promise<void> {
    const signed = await this.programs.code(account.id, o.attempt, o.code);
    if (signed === "unsure") {
      await this.undo(actorId, account);
    }
    if (signed === undefined || signed === "unsure") {
      throw new Refusal(L("core.ai.accountCode"));
    }
    await this.signed(actorId, account, { askedAt: o.askedAt, signed });
  }

  private async signed(
    actorId: string,
    account: PlanAccount,
    o: { askedAt: number; signed: SignedIn }
  ): Promise<void> {
    try {
      await this.keep(actorId, account.id, o);
    } catch (error) {
      await this.undo(actorId, account);
      throw error;
    }
  }

  // The first account of an installation where nothing answers by default
  // becomes its default. `askedAt`: since when whoever signed in has to have
  // been here.
  private async keep(
    actorId: string,
    id: string,
    { askedAt, signed }: { askedAt: number; signed: SignedIn }
  ): Promise<void> {
    const now = Date.now();
    await this.change(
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
      },
      askedAt
    );
  }

  // The sign-in was made and could not be recorded, as when whoever made it
  // stopped running the installation meanwhile, or nothing says whether it was
  // made. What it left answers for nobody: the account asks for another
  // sign-in, and the history says why.
  private async undo(actorId: string, account: PlanAccount): Promise<void> {
    try {
      await this.programs.signOut(account);
    } finally {
      await transaction(this.pool, async (c) => {
        await lockAdministration(c);
        const [row] = await drizzleOn(c)
          .update(aiAccounts)
          .set({ limitedUntil: null, status: "signed-out", usage: null })
          .where(eq(aiAccounts.id, account.id))
          .returning();
        if (row !== undefined) {
          await note(c, actorId, "ai.account_sign_in_undone", {
            at: Date.now(),
            name: row.name,
            provider: row.provider,
            target: account.id,
          });
        }
      });
      await this.o.reload();
      this.o.changed?.();
    }
  }

  // Ends a sign-in under way, when it is this one. An account that never had
  // one goes with it. One whose code was given is past that: it ends as it
  // would, and what it made is kept or undone.
  async cancel(actorId: string, { attempt, id }: AttemptOf): Promise<void> {
    const account = await this.look(actorId, id);
    await this.finishing.get(id);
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

  private async change(
    actorId: string,
    apply: Change,
    askedAt?: number
  ): Promise<void> {
    await transaction(this.pool, async (c) => {
      await lockAdministration(c);
      await administrator(c, actorId, askedAt);
      await apply(c, drizzleOn(c));
    });
    await this.o.reload();
  }
}

// The accounts there are, for the program's folders at the server's start.
export async function planAccounts(pool: Pool): Promise<PlanAccount[]> {
  return await transaction(
    pool,
    async (c) =>
      await drizzleOn(c)
        .select({ id: aiAccounts.id, provider: aiAccounts.provider })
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
