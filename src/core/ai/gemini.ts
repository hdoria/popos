// Google's Interactions API (ai.google.dev/api/interactions-api), with
// store: false: a read round resends every step as it came, thoughts and their
// signatures included, then the results. It has no switch for one call per
// answer, so more than one can come even where only one may go.
import type { AiModel } from "../../shared/ai-providers";
import {
  exchange,
  isRecord,
  records,
  replayedTools,
  roomyLimit,
  settle,
  turnsOf,
  wordIn,
} from "./service";
import type {
  AgentService,
  Answer,
  ReplyRequest,
  ReplyTurn,
  Transport,
} from "./service";

const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta";

export const geminiHeaders = (key: string): Record<string, string> => ({
  "x-goog-api-key": key,
});

const stepOf = (t: ReplyTurn): unknown => ({
  content: [
    { text: t.text, type: "text" },
    ...(t.files ?? []).map((f) => ({
      data: f.data.toString("base64"),
      mime_type: f.kind === "image" ? f.mime : "application/pdf",
      type: f.kind === "image" ? "image" : "document",
    })),
  ],
  type: t.role === "user" ? "user_input" : "model_output",
});

const callNames = (items: unknown[]): unknown[] =>
  records(items)
    .filter((s) => s.type === "function_call")
    .map((s) => s.name);

function bodyOf(request: ReplyRequest, model: AiModel): unknown {
  const reads = request.reads ?? [];
  const offered = request.tools ?? [];
  const tools =
    offered.length > 0
      ? offered
      : replayedTools(reads.flatMap((r) => callNames(r.items)));
  return {
    generation_config: {
      max_output_tokens: roomyLimit(request),
      thinking_level: request.effort ?? "low",
      ...(tools.length > 0
        ? { tool_choice: offered.length > 0 ? "auto" : "none" }
        : {}),
    },
    input: [
      ...turnsOf(request).map(stepOf),
      ...reads.flatMap((r) => [
        ...r.items,
        ...r.results.map(({ callId, output }, i) => ({
          call_id: callId,
          name: callNames(r.items)[i],
          result: [{ text: output, type: "text" }],
          type: "function_result",
        })),
      ]),
    ],
    model: model.id,
    store: false,
    system_instruction: request.instructions,
    ...(tools.length > 0
      ? {
          tools: tools.map((t) => ({
            description: t.description,
            name: t.name,
            parameters: t.parameters,
            type: "function",
          })),
        }
      : {}),
  };
}

const ENDS: Record<string, Answer["end"]> = {
  completed: "completed",
  incomplete: "cut",
  requires_action: "completed",
};

function answerOf(body: Record<string, unknown>): Answer {
  const steps = records(body.steps);
  return {
    calls: steps
      .filter((s) => s.type === "function_call")
      .map((s) => ({ arguments: s.arguments, id: s.id, name: s.name })),
    end: wordIn(ENDS, body.status) ?? "failed",
    items: steps,
    text: steps
      .filter((s) => s.type === "model_output")
      .flatMap((s) => records(s.content))
      .filter((p) => p.type === "text" && typeof p.text === "string")
      .map((p) => p.text)
      .join(""),
  };
}

export function geminiService(
  key: string,
  model: AiModel,
  transport: Transport
): AgentService {
  return {
    model: model.id,
    provider: "gemini",
    async reply(request, signal) {
      return await exchange(
        transport,
        {
          body: bodyOf(request, model),
          headers: geminiHeaders(key),
          url: `${GEMINI_URL}/interactions`,
        },
        signal,
        (raw) => {
          const body = isRecord(raw) ? raw : {};
          return {
            outcome: settle(answerOf(body), request.tools ?? []),
            tokens: isRecord(body.usage) ? body.usage.total_tokens : undefined,
          };
        }
      );
    },
    efforts: model.efforts,
    takes: model,
  };
}
