// An agent answering through a subscription (docs/adr/0012): the same request
// every provider's module takes, handed to the subscription's own program one
// round at a time. What comes back goes through the rules every provider's
// answer does (service.ts).
import { modelOf } from "../../shared/ai-providers";
import type { AiChoice } from "../../shared/ai-providers";
import { TURNS } from "../engines/grok-round";
import type { PlanAnswer, PlanFailure, PlanRound } from "../engines/plan-round";
import { records, roomyLimit, settle, turnsOf } from "./service";
import type {
  AgentService,
  ReplyOutcome,
  ReplyRequest,
  ServiceFailure,
} from "./service";

const FAILURES: Record<PlanFailure, ServiceFailure> = {
  limit: "plan-limit",
  managed: "account-managed",
  missing: "program-missing",
  private: "account-private",
  rejected: "rejected",
  "signed-out": "signed-out",
  unavailable: "unavailable",
};

function outcomeOf(
  answer: PlanAnswer,
  request: ReplyRequest,
  signal: AbortSignal
): ReplyOutcome {
  const tokens = answer.tokens === undefined ? {} : { tokens: answer.tokens };
  if (!answer.ok) {
    return {
      ok: false,
      reason: signal.aborted ? "timeout" : FAILURES[answer.reason],
      ...(answer.until === undefined ? {} : { until: answer.until }),
      ...(answer.unsent === true ? { unsent: true } : {}),
      ...tokens,
    };
  }
  const { calls } = answer;
  const items = calls.map((c) => ({ arguments: c.arguments, tool: c.name }));
  return {
    ...settle(
      { calls, end: answer.end, items, text: answer.text },
      request.tools ?? []
    ),
    ...tokens,
  };
}

export function planService(
  choice: AiChoice & { account: string },
  o: {
    answer: (round: PlanRound, signal: AbortSignal) => Promise<PlanAnswer>;
    // Told of every answer, for the account's state.
    answered: (answer: PlanAnswer) => Promise<void>;
  }
): AgentService | undefined {
  const model = modelOf(choice);
  return (
    model && {
      account: choice.account,
      ...(choice.provider === "xai" ? { asks: TURNS } : {}),
      efforts: model.efforts,
      model: model.id,
      provider: choice.provider,
      reply: async (request, signal) => {
        const answer = await o.answer(
          {
            effort: request.effort ?? "low",
            lookups: (request.reads ?? []).flatMap((read) =>
              records(read.items).map((item, i) => ({
                arguments: String(item.arguments),
                result: read.results[i]?.output ?? "",
                tool: String(item.tool),
              }))
            ),
            maxOutputTokens: model.thinks
              ? roomyLimit(request)
              : request.maxOutputTokens,
            model: model.id,
            system: request.instructions,
            still: request.still ?? (async () => await Promise.resolve(false)),
            tools: request.tools ?? [],
            turns: turnsOf(request),
            ...(request.asker === undefined ? {} : { asker: request.asker }),
            ...(request.waits === undefined ? {} : { waits: request.waits }),
            ...(request.wrote === undefined ? {} : { wrote: request.wrote }),
          },
          signal
        );
        await o.answered(answer);
        return outcomeOf(answer, request, signal);
      },
      takes: model,
    }
  );
}
