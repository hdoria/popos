// The AI providers of an installation on PostgreSQL (docs/postgres-agents.md,
// docs/adr/0010): the keys its owner and administrators connect, what answers
// by default, and the service each call goes through.
//
// Only the owner and administrators change any of it, read again from the
// database under the administration lock. Whoever manages agents reads which
// providers are connected, to pick from, and nothing of their keys. A key is
// checked with its provider before it is kept, is sealed under the server's
// own key (ai-keys.ts), and never leaves this module but to its provider.
import { randomUUID } from "node:crypto";

import { and, count, eq, isNotNull, isNull } from "drizzle-orm";
import type { Pool, PoolClient } from "pg";

import type { AgentServiceState } from "../../shared/agents";
import { isAiLimit } from "../../shared/ai-limit";
import {
  AI_CATALOG,
  AI_KEY,
  KEY_PROVIDERS,
  aiChoice,
  aiKey,
  isKeyProvider,
  sameChoice,
} from "../../shared/ai-providers";
import type {
  AiChoice,
  AiConnection,
  AiOptions,
  KeyProvider,
  AiSettings,
} from "../../shared/ai-providers";
import { L } from "../../shared/lang";
import { checkKey, serviceFor } from "../ai/providers";
import type { KeyCheck } from "../ai/providers";
import { fetchTransport } from "../ai/service";
import type { AgentService, Probe, Transport } from "../ai/service";
import {
  actorOf,
  audit,
  lockAdministration,
  permissionsIn,
  refuse,
  shareAdministration,
} from "./administration";
import { anyAccount, offersAccount, PostgresAiAccounts } from "./ai-accounts";
import type { PlanPrograms } from "./ai-accounts";
import {
  administrator,
  defaultIn,
  note,
  putDefault,
} from "./ai-administration";
import type { AiKeys } from "./ai-keys";
import { limited, putLimit } from "./ai-limit";
import type { AiServices, AskedBy, Unanswered } from "./ai-services";
import { recordAiUse } from "./ai-usage";
import type { AiUse } from "./ai-usage";
import { drizzleOn } from "./drizzle";
import type { Tx } from "./drizzle";
import {
  OPENAI_KEY_ENV,
  openAiService,
  responsesService,
} from "./openai-responses";
import { Refusal } from "./refusal";
import { agents, aiConnections, aiDefault } from "./schema";
import { still, transaction } from "./transaction";

const CHECK_MS = 15_000;
const SNAPSHOT = "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY";

type Row = typeof aiConnections.$inferSelect;

// What answers, and the saved key it does it with: a new key is a new row.
interface Chosen {
  connection?: string;
  service: AgentService;
}

const sameAnswer = (a: Chosen, b: Chosen): boolean =>
  a.connection === b.connection &&
  a.service.provider === b.service.provider &&
  a.service.model === b.service.model &&
  a.service.account === b.service.account;

export interface AiConnectionsOptions {
  keys: AiKeys;
  // The server's settings: TUCANO_OPENAI_API_KEY and TUCANO_OPENAI_MODEL.
  env?: Readonly<Record<string, string | undefined>>;
  transport?: Transport;
  probe?: Probe;
  // The programs subscriptions answer through, and who hears that an account
  // changed on its own.
  programs: PlanPrograms;
  changed?: () => void;
  // Told that what a call spent could not be kept.
  usageFailed?: (error: unknown) => void;
}

const REFUSALS: Record<
  Exclude<KeyCheck, "ok">,
  (provider: string) => string
> = {
  outdated: (provider) => L("core.ai.checkOutdated", { provider }),
  refused: () => L("core.ai.keyRefused"),
  unreachable: () => L("core.ai.checkFailed"),
};

async function connectionOf(
  db: Tx,
  provider: KeyProvider
): Promise<Row | undefined> {
  const [row] = await db
    .select()
    .from(aiConnections)
    .where(eq(aiConnections.provider, provider));
  return row;
}

async function anyConnected(db: Tx): Promise<boolean> {
  const rows = await db
    .select({ id: aiConnections.id })
    .from(aiConnections)
    .limit(1);
  return rows.length > 0 || (await anyAccount(db));
}

export class PostgresAiConnections implements AiServices {
  private readonly keys: AiKeys;
  private readonly transport: Transport;
  private readonly probe: Probe;
  // What the server's own settings name, and their key, for an agent that
  // chose one of OpenAI's models.
  private readonly own: { key: string; model: string } | undefined;
  private readonly pool: Pool;
  private readonly usageFailed: ((error: unknown) => void) | undefined;
  readonly accounts: PostgresAiAccounts;
  private connected = false;
  private loading: Promise<void> = Promise.resolve();

  constructor(pool: Pool, o: AiConnectionsOptions) {
    this.pool = pool;
    this.keys = o.keys;
    this.transport = o.transport ?? fetchTransport;
    this.probe = o.probe ?? fetchTransport;
    this.usageFailed = o.usageFailed;
    const model = openAiService(o.env ?? {}, this.transport)?.model;
    const key = o.env?.[OPENAI_KEY_ENV]?.trim();
    this.own =
      model !== undefined && key !== undefined ? { key, model } : undefined;
    this.accounts = new PostgresAiAccounts(pool, {
      changed: o.changed,
      ownDefault: this.own !== undefined,
      programs: o.programs,
      reload: async () => {
        try {
          await this.load();
        } catch {
          // The change is kept. Without an account left, each call says so.
          this.connected = true;
        }
      },
    });
  }

  // Whether anything is connected here: before anyone connects, and after each
  // change. One read at a time, in the order asked: two finishing out of order
  // would leave what the older one saw.
  async load(): Promise<void> {
    const loading = this.readAfter(this.loading);
    this.loading = loading;
    await loading;
  }

  private async readAfter(previous: Promise<void>): Promise<void> {
    // Whoever asked for the previous read hears that it failed.
    await Promise.allSettled([previous]);
    await transaction(
      this.pool,
      async (c) => {
        await this.reload(c);
      },
      SNAPSHOT
    );
  }

  private async reload(c: PoolClient): Promise<void> {
    this.connected = await anyConnected(drizzleOn(c));
  }

  // ---------- answering (AiServices) ----------

  state(): AgentServiceState {
    return this.own !== undefined || this.connected
      ? "available"
      : "unavailable";
  }

  // Whatever answers does it within the month's limit. A call waits for its
  // room there, so a key is chosen again before it is used: one removed or
  // replaced meanwhile gets nothing.
  async resolve(
    db: Tx,
    choice: AiChoice | null,
    askedBy: AskedBy
  ): Promise<AgentService | Unanswered> {
    const found = await this.chosen(db, choice, askedBy);
    if (typeof found === "string") {
      return found;
    }
    const again = still(this.pool, async (c) => {
      await shareAdministration(c);
      const now = await this.chosen(drizzleOn(c), choice, askedBy);
      return typeof now !== "string" && sameAnswer(found, now);
    });
    return limited(found.service, this.pool, this.usageFailed, again);
  }

  private async chosen(
    db: Tx,
    choice: AiChoice | null,
    askedBy: AskedBy
  ): Promise<Chosen | Unanswered> {
    const use = choice ?? (await defaultIn(db));
    const { own } = this;
    if (use === null && own === undefined) {
      return "not-configured";
    }
    if (use?.account !== undefined) {
      const service = await this.accounts.resolve(
        db,
        { ...use, account: use.account },
        askedBy
      );
      return typeof service === "string" ? service : { service };
    }
    const provider = use?.provider ?? "openai";
    if (!isKeyProvider(provider)) {
      return "provider-unavailable";
    }
    const row = await connectionOf(db, provider);
    const key = row === undefined ? this.serverKey(provider) : this.keyOf(row);
    if (key === undefined || (row !== undefined && row.status !== "ready")) {
      return "provider-unavailable";
    }
    // With no default chosen, the server's own model, which the list may not
    // have, through the key saved here when there is one.
    const service =
      use === null
        ? own && responsesService({ key, model: own.model }, this.transport)
        : serviceFor(use, key, this.transport);
    return service === undefined
      ? "provider-unavailable"
      : { connection: row?.id, service };
  }

  async spent(use: AiUse): Promise<void> {
    try {
      await recordAiUse(this.pool, use);
    } catch (error) {
      this.usageFailed?.(error);
    }
  }

  private serverKey(provider: KeyProvider): string | undefined {
    return provider === "openai" ? this.own?.key : undefined;
  }

  private keyOf(row: Row): string | undefined {
    return this.keys.open(
      { provider: row.provider, row: row.id },
      row.sealedKey
    );
  }

  // ---------- reading ----------

  // The connected providers, for the owner and administrators.
  async settings(actorId: string): Promise<AiSettings> {
    return await transaction(
      this.pool,
      async (c) => {
        await administrator(c, actorId);
        const db = drizzleOn(c);
        const rows = await db.select().from(aiConnections);
        const using = await db
          .select({ agents: count(), provider: agents.aiProvider })
          .from(agents)
          .where(
            and(
              isNull(agents.archivedAt),
              isNotNull(agents.aiProvider),
              isNull(agents.aiAccount)
            )
          )
          .groupBy(agents.aiProvider);
        const connections = KEY_PROVIDERS.flatMap(
          (provider): AiConnection[] => {
            const row = rows.find((r) => r.provider === provider);
            const of = {
              agents: using.find((u) => u.provider === provider)?.agents ?? 0,
              provider,
            };
            if (row !== undefined) {
              const readable = this.keyOf(row) !== undefined;
              return [
                {
                  ...of,
                  checkedAt: row.checkedAt,
                  last4: row.last4,
                  source: "settings",
                  state: readable ? row.status : "unreadable",
                },
              ];
            }
            return this.serverKey(provider) === undefined
              ? []
              : [{ ...of, source: "server", state: "ready" }];
          }
        );
        return {
          accounts: await this.accounts.list(db, actorId),
          connections,
          default: await defaultIn(db),
          ...(this.own ? { serverModel: this.own.model } : {}),
        };
      },
      SNAPSHOT
    );
  }

  // What an agent can use, for whoever manages agents.
  async options(actorId: string): Promise<AiOptions> {
    return await transaction(
      this.pool,
      async (c) => {
        const actor = await actorOf(c, actorId);
        const permissions = await permissionsIn(c, actor.id);
        if (!permissions.includes("manage_agents")) {
          refuse("not-allowed");
        }
        const db = drizzleOn(c);
        const rows = await db
          .select({ provider: aiConnections.provider })
          .from(aiConnections);
        const own = this.own && {
          model: this.own.model,
          provider: "openai" as const,
        };
        return {
          accounts: await this.accounts.options(db, actor.id),
          default: (await defaultIn(db)) ?? own ?? null,
          providers: KEY_PROVIDERS.filter(
            (p) =>
              rows.some((r) => r.provider === p) ||
              this.serverKey(p) !== undefined
          ),
        };
      },
      SNAPSHOT
    );
  }

  async offers(db: Tx, choice: AiChoice): Promise<boolean> {
    if (choice.account !== undefined) {
      return await offersAccount(db, choice);
    }
    if (!isKeyProvider(choice.provider)) {
      return false;
    }
    if (this.serverKey(choice.provider) !== undefined) {
      return true;
    }
    const rows = await db
      .select({ id: aiConnections.id })
      .from(aiConnections)
      .where(eq(aiConnections.provider, choice.provider));
    return rows.length > 0;
  }

  // ---------- changing ----------

  // A provider's key, new or in place of the one there. The first provider of
  // an installation where nothing answers by default becomes its default.
  async connect(
    actorId: string,
    p: { provider: unknown; key: unknown },
    now = Date.now()
  ): Promise<void> {
    const askedAt = Date.now();
    const provider = isKeyProvider(p.provider) ? p.provider : refuse("invalid");
    const key = aiKey(p.key);
    if (typeof p.key === "string" && p.key.trim().length > AI_KEY.max) {
      throw new Refusal(L("core.ai.keyTooLong", { max: AI_KEY.max }));
    }
    if (key === undefined) {
      throw new Refusal(L("core.ai.keyInvalid"));
    }
    await transaction(this.pool, async (c) => {
      await administrator(c, actorId);
    });
    await this.verify(provider, key);
    await this.change(
      actorId,
      async (c, db) => {
        const replaced = await db
          .delete(aiConnections)
          .where(eq(aiConnections.provider, provider))
          .returning({ id: aiConnections.id });
        const id = randomUUID();
        await db.insert(aiConnections).values({
          checkedAt: now,
          createdAt: now,
          id,
          last4: key.slice(-4),
          provider,
          sealedKey: this.keys.seal({ provider, row: id }, key),
        });
        const kind = replaced.length > 0 ? "ai.replaced" : "ai.connected";
        await note(c, actorId, kind, { at: now, provider });
        if (this.own === undefined && (await defaultIn(db)) === null) {
          const model = AI_CATALOG[provider].models[0].id;
          await putDefault(db, { model, provider }, now);
          await note(c, actorId, "ai.default", { at: now, model, provider });
        }
      },
      askedAt
    );
  }

  // The kept key against its provider again. After a restore, this is what
  // lets it answer.
  async check(
    actorId: string,
    provider: unknown,
    now = Date.now()
  ): Promise<void> {
    const which = isKeyProvider(provider) ? provider : refuse("invalid");
    const askedAt = Date.now();
    const row = await transaction(this.pool, async (c) => {
      await administrator(c, actorId);
      return (await connectionOf(drizzleOn(c), which)) ?? null;
    });
    const key = row === null ? this.serverKey(which) : this.keyOf(row);
    if (key === undefined) {
      throw row === null
        ? new Refusal(L("core.ai.notConnected"))
        : new Refusal(L("core.ai.unreadable"));
    }
    await this.verify(which, key);
    if (row === null) {
      return;
    }
    await this.change(
      actorId,
      async (c, db) => {
        const checked = await db
          .update(aiConnections)
          .set({ checkedAt: now, status: "ready" })
          .where(eq(aiConnections.id, row.id))
          .returning({ id: aiConnections.id });
        if (checked.length === 0) {
          refuse("changed");
        }
        await note(c, actorId, "ai.checked", { at: now, provider: which });
      },
      askedAt
    );
  }

  // Forgets a provider's key. What used it keeps naming it, and stops.
  async remove(
    actorId: string,
    provider: unknown,
    now = Date.now()
  ): Promise<void> {
    const which = isKeyProvider(provider) ? provider : refuse("invalid");
    await this.change(actorId, async (c, db) => {
      const gone = await db
        .delete(aiConnections)
        .where(eq(aiConnections.provider, which))
        .returning({ id: aiConnections.id });
      if (gone.length > 0) {
        await note(c, actorId, "ai.removed", { at: now, provider: which });
      }
    });
  }

  // What answers for whoever has no choice of their own; null: the server's
  // own settings.
  async setDefault(
    actorId: string,
    asked: unknown,
    now = Date.now()
  ): Promise<void> {
    const choice =
      asked === null ? null : (aiChoice(asked) ?? refuse("invalid"));
    await this.change(actorId, async (c, db) => {
      const was = await defaultIn(db);
      if (choice === null) {
        if (this.own === undefined) {
          refuse("invalid");
        }
        await db.delete(aiDefault);
      } else {
        if (!(await this.offers(db, choice))) {
          throw new Refusal(L("core.ai.notConnected"));
        }
        await putDefault(db, choice, now);
      }
      if (!sameChoice(was, choice)) {
        await note(c, actorId, "ai.default", {
          at: now,
          provider: choice?.provider ?? "server",
          ...(choice === null ? {} : { model: choice.model }),
        });
      }
    });
  }

  // The month's limit in tokens; null takes it away. A call already sent goes
  // on; the next one meets the new limit.
  async setLimit(
    actorId: string,
    asked: unknown,
    now = Date.now()
  ): Promise<void> {
    const tokens =
      asked === null || isAiLimit(asked) ? asked : refuse("invalid");
    await this.change(actorId, async (c, db) => {
      const was = await putLimit(db, tokens);
      if (was !== tokens) {
        await audit(c, {
          actor: actorId,
          at: now,
          detail: { tokens, was },
          kind: "ai.limit",
          target: "ai",
        });
      }
    });
  }

  private async verify(provider: KeyProvider, key: string): Promise<void> {
    const signal = AbortSignal.timeout(CHECK_MS);
    const found = await checkKey(provider, key, signal, this.probe);
    if (found !== "ok") {
      throw new Refusal(REFUSALS[found](AI_CATALOG[provider].name));
    }
  }

  // Under the lock every dispatch shares: a call already sent finishes with
  // the key it had, one that waited for its room reads this before it goes
  // (resolve), and the next one reads what this left.
  private async change(
    actorId: string,
    apply: (c: PoolClient, db: Tx) => Promise<void>,
    askedAt?: number
  ): Promise<void> {
    const left = await transaction(this.pool, async (c) => {
      await lockAdministration(c);
      await administrator(c, actorId, askedAt);
      const db = drizzleOn(c);
      await apply(c, db);
      return await anyConnected(db);
    });
    try {
      await this.load();
    } catch {
      // The change is kept: saying it failed would be wrong, and so would going
      // on as before it.
      this.connected = left;
    }
  }
}
