// The month's limit on what AI services may use here, in tokens (0070,
// docs/postgres-reports.md). A call takes its room before it leaves and gives
// back what it didn't use, so calls at the same time can't pass the limit
// together. Without a limit the month is counted all the same.
import { eq } from "drizzle-orm";
import type { Pool } from "pg";

import type { MonthlyLimit } from "../../shared/ai-limit";
import { roomyLimit } from "../ai/service";
import type {
  AgentService,
  ReplyOutcome,
  ReplyRequest,
  ServiceFailure,
} from "../ai/service";
import { aiLimit, aiMonths } from "./ai-schema";
import type { Tx } from "./drizzle";

// The month on this server's clock, as the usage page has it (usageWindow).
export function monthOf(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

// How much a call may use, known only once it is over. On the high side: a
// token is about four bytes of English and three of most other languages.
const BYTES_A_TOKEN = 3;
const PICTURE_TOKENS = 5000;
// By its size, for want of its pages: a scanned page weighs far more than one
// of words. A long PDF of words alone may use more than its room.
const PDF_TOKENS = 5000;
const PDF_BYTES_A_TOKEN = 20;

export function roomFor(request: ReplyRequest, asks = 1): number {
  const { input, instructions, reads = [], tools = [] } = request;
  const words = JSON.stringify([
    instructions,
    input.map((t) => t.text),
    reads,
    tools,
  ]);
  const files = input
    .flatMap((t) => t.files ?? [])
    .map((f) =>
      f.kind === "pdf"
        ? Math.max(PDF_TOKENS, Math.ceil(f.data.length / PDF_BYTES_A_TOKEN))
        : PICTURE_TOKENS
    );
  const once = files.reduce(
    (n, v) => n + v,
    Math.ceil(Buffer.byteLength(words) / BYTES_A_TOKEN) + roomyLimit(request)
  );
  return tools.length > 0 ? once * asks : once;
}

// The service turned the call away: without a count, nothing was used.
const UNUSED: ReadonlySet<ServiceFailure> = new Set([
  "account-managed",
  "plan-limit",
  "program-missing",
  "rate-limited",
  "rejected",
  "signed-out",
]);

// It broke halfway: what was counted until then isn't all that may be billed.
const BROKEN: ReadonlySet<ServiceFailure> = new Set([
  "account-private",
  "network",
  "timeout",
  "unavailable",
]);

// Without a count, whatever may have been billed keeps its room.
export function usedBy(outcome: ReplyOutcome, room: number): number {
  const { ok, tokens } = outcome;
  if (ok) {
    return tokens ?? room;
  }
  if (outcome.unsent === true || outcome.unbilled === true) {
    return 0;
  }
  if (BROKEN.has(outcome.reason)) {
    return Math.max(tokens ?? 0, room);
  }
  return tokens ?? (UNUSED.has(outcome.reason) ? 0 : room);
}

// All of the room is held until the call ends, and what no count vouches for
// stays held. One statement: of two calls that arrive together, the second reads what the
// first took.
async function take(pool: Pool, month: string, room: number): Promise<boolean> {
  const { rowCount } = await pool.query(
    `INSERT INTO ai_months AS m (month, tokens, held)
     SELECT $1, $2::bigint, $2::bigint WHERE NOT EXISTS (SELECT 1 FROM ai_limit WHERE tokens < $2::bigint)
     ON CONFLICT (month) DO UPDATE SET tokens = m.tokens + excluded.tokens, held = m.held + excluded.held
      WHERE m.tokens + excluded.tokens <= coalesce((SELECT tokens FROM ai_limit), 9223372036854775807)`,
    [month, room]
  );
  return rowCount === 1;
}

async function giveBack(
  pool: Pool,
  month: string,
  { held, tokens }: { held: number; tokens: number }
): Promise<void> {
  await pool.query(
    "UPDATE ai_months SET tokens = tokens - $2, held = held - $3 WHERE month = $1",
    [month, tokens, held]
  );
}

// Taking the room is a wait, outside the locks the call was made under: what
// allowed it may be over by now. A subscription asks by itself, right before
// its program starts (plan-service.ts).
async function mayGo(
  service: AgentService,
  request: ReplyRequest,
  signal: AbortSignal,
  chosen: () => Promise<boolean>
): Promise<boolean> {
  const stands =
    service.account !== undefined ||
    ((await request.still?.()) === true && (await chosen()));
  return stands && !signal.aborted;
}

// The same service, within the month's limit. `failed` hears of a count that
// could not be kept: before a call, nothing is sent; after it, the call goes on
// counting for all the room it took. `chosen`: whether this is still the
// service that would answer; a subscription is not asked.
export function limited(
  service: AgentService,
  pool: Pool,
  failed?: (error: unknown) => void,
  chosen = async (): Promise<boolean> => await Promise.resolve(true)
): AgentService {
  return {
    ...service,
    reply: async (request, signal) => {
      if (signal.aborted) {
        return { ok: false, reason: "timeout", unsent: true };
      }
      const month = monthOf(Date.now());
      const room = roomFor(request, service.asks);
      try {
        if (!(await take(pool, month, room))) {
          return { ok: false, reason: "spending-limit", unsent: true };
        }
      } catch (error) {
        failed?.(error);
        return { ok: false, reason: "unavailable", unsent: true };
      }
      const outcome: ReplyOutcome = (await mayGo(
        service,
        request,
        signal,
        chosen
      ))
        ? await service.reply(request, signal)
        : {
            ok: false,
            reason: signal.aborted ? "timeout" : "unavailable",
            unsent: true,
          };
      const spent = usedBy(outcome, room);
      const held = Math.max(0, spent - (outcome.tokens ?? 0));
      if (spent !== room || held !== room) {
        try {
          await giveBack(pool, month, {
            held: room - held,
            tokens: room - spent,
          });
        } catch (error) {
          failed?.(error);
        }
      }
      return outcome;
    },
  };
}

// The limit and what counts toward it this month.
export async function monthlyLimit(db: Tx, now: number): Promise<MonthlyLimit> {
  const [limit] = await db.select({ tokens: aiLimit.tokens }).from(aiLimit);
  const [month] = await db
    .select({ held: aiMonths.held, tokens: aiMonths.tokens })
    .from(aiMonths)
    .where(eq(aiMonths.month, monthOf(now)));
  return {
    held: month?.held ?? 0,
    limit: limit?.tokens ?? null,
    used: month?.tokens ?? 0,
  };
}

// Null: no limit. Returns the one there was.
export async function putLimit(
  db: Tx,
  tokens: number | null
): Promise<number | null> {
  const [was] = await db.select({ tokens: aiLimit.tokens }).from(aiLimit);
  await (tokens === null
    ? db.delete(aiLimit)
    : db
        .insert(aiLimit)
        .values({ tokens })
        .onConflictDoUpdate({ set: { tokens }, target: aiLimit.singleton }));
  return was?.tokens ?? null;
}
