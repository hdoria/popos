// Google's Interactions API (ai.google.dev/api/interactions-api), with
// store: false: a read round resends every step as it came, thoughts and their
// signatures included, then the results. It has no switch for one call per
// answer, so more than one can come even where only one may go.
import type { AiModel } from "../../shared/ai-providers";
import { failedWith, piece, piecedArguments } from "./event-stream";
import type { Parts } from "./event-stream";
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

function bodyOf(
  request: ReplyRequest,
  model: AiModel
): Record<string, unknown> {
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

const textOf = (steps: Record<string, unknown>[]): string =>
  steps
    .filter((s) => s.type === "model_output")
    .flatMap((s) => records(s.content))
    .filter((p) => p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("");

function answerOf(body: Record<string, unknown>): Answer {
  const steps = records(body.steps);
  return {
    calls: steps
      .filter((s) => s.type === "function_call")
      .map((s) => ({ arguments: s.arguments, id: s.id, name: s.name })),
    end: wordIn(ENDS, body.status) ?? "failed",
    items: steps,
    text: textOf(steps),
  };
}

// The events of ai.google.dev/gemini-api/docs/interactions/streaming. The last
// one brings how it ended and the count, but no step: those are put together
// from their own pieces. An answer cut before it, or by an `error`, is none.
function partsOf(): Parts {
  const steps = new Map<unknown, Record<string, unknown>>();
  const pieces = new Map<unknown, string>();
  let end: Record<string, unknown> = {};
  const grows = (index: unknown, delta: Record<string, unknown>): void => {
    const step = steps.get(index);
    if (step === undefined) {
      return;
    }
    if (delta.type === "text") {
      const content = records(step.content);
      const last = content.at(-1);
      step.content =
        last?.type === "text"
          ? [
              ...content.slice(0, -1),
              { ...last, text: piece(last.text) + piece(delta.text) },
            ]
          : [...content, { text: piece(delta.text), type: "text" }];
    } else if (delta.type === "thought_signature") {
      step.signature = delta.signature;
    } else if (delta.type === "thought_summary") {
      step.summary = [...records(step.summary), delta.content];
    } else if (delta.type === "arguments_delta") {
      pieces.set(index, piece(pieces.get(index)) + piece(delta.arguments));
    }
  };
  return {
    hear: ({ delta, error, event_type: type, index, interaction, step }) => {
      if (type === "step.start" && isRecord(step)) {
        steps.set(index, { ...step });
      } else if (type === "step.delta" && isRecord(delta)) {
        grows(index, delta);
      } else if (type === "interaction.completed" && isRecord(interaction)) {
        end = interaction;
        return "last";
      } else if (type === "error") {
        return failedWith(isRecord(error) && error.code, steps.size > 0);
      }
      return "more";
    },
    said: () => textOf([...steps.values()]),
    whole: () => ({
      status: end.status,
      steps: [...steps].map(([index, step]) => {
        const args = piece(pieces.get(index));
        return args === ""
          ? step
          : { ...step, arguments: piecedArguments(args) };
      }),
      usage: end.usage,
    }),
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
          parts: {
            asks: { stream: true },
            start: partsOf,
            wrote: request.wrote,
          },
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
