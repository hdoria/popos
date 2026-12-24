// What a call to an AI service outside an agent's answer spent (0065,
// docs/postgres-reports.md). An agent's answers keep their own receipts
// (reply-receipts.ts).
import type { Pool } from "pg";

import type { AiProvider } from "../../shared/ai-providers";
import type { AgentService } from "../ai/service";
import type { UsagePurpose } from "./ai-schema";

export interface AiUse {
  at: number;
  model: string;
  ms: number;
  personId: string;
  provider?: AiProvider;
  purpose: UsagePurpose;
  status: "ok" | "failed";
  tokens?: number;
}

// Whoever asked is locked against a purge under way: it either clears this row
// too or has already won, and then the row names nobody.
export async function recordAiUse(pool: Pool, use: AiUse): Promise<void> {
  await pool.query(
    `INSERT INTO ai_usage (purpose, person_id, provider, model, tokens, ms, status, at)
     VALUES ($1, (SELECT id FROM people WHERE id = $2 AND purged_at IS NULL FOR SHARE), $3, $4, $5, $6, $7, $8)`,
    [
      use.purpose,
      use.personId,
      use.provider ?? null,
      use.model,
      use.tokens ?? null,
      use.ms,
      use.status,
      use.at,
    ]
  );
}

// The same service, telling `spent` of every call it answers before whoever
// asked gets the answer: whether it is used or not, it cost the same.
export function measured(
  service: AgentService,
  what: Pick<AiUse, "personId" | "purpose">,
  spent: (use: AiUse) => Promise<void>
): AgentService {
  const { model, provider } = service;
  return {
    ...service,
    reply: async (request, signal) => {
      const started = performance.now();
      const outcome = await service.reply(request, signal);
      // The month's limit kept it here: there was no call.
      if (!outcome.ok && outcome.reason === "spending-limit") {
        return outcome;
      }
      await spent({
        ...what,
        at: Date.now(),
        model,
        ms: Math.round(performance.now() - started),
        provider,
        status: outcome.ok ? "ok" : "failed",
        tokens: outcome.tokens,
      });
      return outcome;
    },
  };
}
