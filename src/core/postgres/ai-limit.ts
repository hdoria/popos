// The month's limit on what AI services may use here, in tokens (0068,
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
const PICTURE_TOKENS = 2000;
const PDF_TOKENS = 3000;
const PDF_BYTES_A_TOKEN = 100;

export function roomFor(request: ReplyRequest): number {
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
  return files.reduce(
    (n, v) => n + v,
    Math.ceil(Buffer.byteLength(words) / BYTES_A_TOKEN) + roomyLimit(request)
  );
}

// The service turned the call away: nothing was used. Any other failure without
// a count may have been billed, and keeps its room.
const UNUSED: ReadonlySet<ServiceFailure> = new Set([
  "account-managed",
  "plan-limit",
  "program-missing",
  "rate-limited",
  "rejected",
  "signed-out",
]);

function used(outcome: ReplyOutcome, room: number): number {
  const unused = !outcome.ok && UNUSED.has(outcome.reason);
  return outcome.tokens ?? (unused ? 0 : room);
}

// One statement: of two calls that arrive together, the second reads what the
// first took.
async function take(pool: Pool, month: string, room: number): Promise<boolean> {
  const { rowCount } = await pool.query(
    `INSERT INTO ai_months AS m (month, tokens)
     SELECT $1, $2::bigint WHERE NOT EXISTS (SELECT 1 FROM ai_limit WHERE tokens < $2::bigint)
     ON CONFLICT (month) DO UPDATE SET tokens = m.tokens + excluded.tokens
      WHERE m.tokens + excluded.tokens <= coalesce((SELECT tokens FROM ai_limit), 9223372036854775807)`,
    [month, room]
  );
  return rowCount === 1;
}

async function giveBack(
  pool: Pool,
  month: string,
  tokens: number
): Promise<void> {
  await pool.query(
    "UPDATE ai_months SET tokens = tokens - $2 WHERE month = $1",
    [month, tokens]
  );
}

// The same service, within the month's limit. `failed` hears of a count that
// could not be kept: before a call, nothing is sent; after it, the call goes on
// counting for all the room it took.
export function limited(
  service: AgentService,
  pool: Pool,
  failed?: (error: unknown) => void
): AgentService {
  const inTime = async (
    request: ReplyRequest,
    signal: AbortSignal
  ): Promise<{ outcome: ReplyOutcome; sent: boolean }> => {
    if (signal.aborted) {
      return { outcome: { ok: false, reason: "timeout" }, sent: false };
    }
    // A subscription's program asks `still` last, and sends nothing without it.
    const { still } = request;
    let sent = service.account === undefined;
    const outcome = await service.reply(
      still === undefined
        ? request
        : {
            ...request,
            still: async () => {
              sent = await still();
              return sent;
            },
          },
      signal
    );
    return { outcome, sent };
  };
  return {
    ...service,
    reply: async (request, signal) => {
      const month = monthOf(Date.now());
      const room = roomFor(request);
      try {
        if (!(await take(pool, month, room))) {
          return { ok: false, reason: "spending-limit" };
        }
      } catch (error) {
        failed?.(error);
        return { ok: false, reason: "unavailable" };
      }
      const { outcome, sent } = await inTime(request, signal);
      const left = room - (sent ? used(outcome, room) : 0);
      if (left !== 0) {
        try {
          await giveBack(pool, month, left);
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
    .select({ tokens: aiMonths.tokens })
    .from(aiMonths)
    .where(eq(aiMonths.month, monthOf(now)));
  return { limit: limit?.tokens ?? null, used: month?.tokens ?? 0 };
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
