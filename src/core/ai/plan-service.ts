// An agent answering through a subscription (docs/adr/0012): the same request
// every provider's module takes, handed to the subscription's own program one
// round at a time. What comes back goes through the rules every provider's
// answer does (service.ts).
import { FILE_TOOL } from "../../shared/agent-made-files";
import { LOOKUP_TOOLS } from "../../shared/agent-service-tools";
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

// A program can't be told to ask one tool at a time. Of several calls that only
// read, the first goes on and the model asks for the rest again; any other
// mix is refused as it is for every provider.
function onlyCall(
  calls: { id: string; name: string; arguments: string }[]
): typeof calls {
  const reads = calls.every(
    (c) => c.name !== "service_propose" && Object.hasOwn(LOOKUP_TOOLS, c.name)
  );
  if (!reads) {
    return calls;
  }
  // A file is the last thing an answer makes: what it asked to read first goes before.
  const first = calls.findIndex((c) => c.name !== FILE_TOOL);
  return calls.slice(Math.max(first, 0), Math.max(first, 0) + 1);
}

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
  const calls = onlyCall(answer.calls);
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
              records(read.items).map((item) => ({
                arguments: String(item.arguments),
                result: read.output,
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
