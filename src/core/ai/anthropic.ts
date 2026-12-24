// Anthropic's Messages API (platform.claude.com/docs/en/api/messages).
// Stateless: a read round replays the assistant's whole content, thinking
// blocks unchanged, then every result in one message. The models listed think
// on their own, so the effort goes in every request and the output limit
// leaves room for it.
import type { AiModel } from "../../shared/ai-providers";
import {
  exchange,
  isRecord,
  records,
  replayedTools,
  roomyLimit,
  settle,
  severalAtOnce,
  tokenSum,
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

const ANTHROPIC_URL = "https://api.anthropic.com/v1";

export const anthropicHeaders = (key: string): Record<string, string> => ({
  "anthropic-version": "2023-06-01",
  "x-api-key": key,
});

const messageOf = (t: ReplyTurn): unknown => {
  const files = (t.files ?? []).map((f) => ({
    source: {
      data: f.data.toString("base64"),
      media_type: f.kind === "image" ? f.mime : "application/pdf",
      type: "base64",
    },
    type: f.kind === "image" ? "image" : "document",
  }));
  return {
    content:
      files.length > 0 ? [...files, { text: t.text, type: "text" }] : t.text,
    role: t.role,
  };
};

function toolsOf(request: ReplyRequest): Record<string, unknown> {
  const offered = request.tools ?? [];
  const names = (request.reads ?? []).flatMap((r) =>
    records(r.items).map((i) => i.name)
  );
  const tools = offered.length > 0 ? offered : replayedTools(names);
  if (tools.length === 0) {
    return {};
  }
  return {
    tool_choice:
      offered.length > 0
        ? { disable_parallel_tool_use: !severalAtOnce(offered), type: "auto" }
        : { type: "none" },
    tools: tools.map((t) => ({
      description: t.description,
      input_schema: t.parameters,
      name: t.name,
      strict: true,
    })),
  };
}

const ENDS: Record<string, Answer["end"]> = {
  end_turn: "completed",
  max_tokens: "cut",
  model_context_window_exceeded: "cut",
  refusal: "refused",
  stop_sequence: "completed",
  tool_use: "completed",
};

function answerOf(body: Record<string, unknown>): Answer {
  const content = records(body.content);
  const uses = content.filter((b) => b.type === "tool_use");
  const reason = String(body.stop_reason);
  // Only this reason says the calls are whole.
  const whole = uses.length === 0 || reason === "tool_use";
  const end = wordIn(ENDS, reason) ?? "failed";
  return {
    calls: uses.map((b) => ({ arguments: b.input, id: b.id, name: b.name })),
    end: end === "completed" && !whole ? "failed" : end,
    items: content,
    text: content
      .filter((b) => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join(""),
  };
}

export function anthropicService(
  key: string,
  model: AiModel,
  transport: Transport
): AgentService {
  return {
    model: model.id,
    provider: "anthropic",
    async reply(request, signal) {
      return await exchange(
        transport,
        {
          body: {
            max_tokens: roomyLimit(request),
            messages: [
              ...turnsOf(request).map(messageOf),
              ...(request.reads ?? []).flatMap((r) => [
                { content: r.items, role: "assistant" },
                {
                  content: r.results.map(({ callId, output }) => ({
                    content: output,
                    tool_use_id: callId,
                    type: "tool_result",
                  })),
                  role: "user",
                },
              ]),
            ],
            model: model.id,
            output_config: { effort: request.effort ?? "low" },
            system: request.instructions,
            ...toolsOf(request),
          },
          headers: anthropicHeaders(key),
          url: `${ANTHROPIC_URL}/messages`,
        },
        signal,
        (raw) => {
          const body = isRecord(raw) ? raw : {};
          const usage = isRecord(body.usage) ? body.usage : {};
          return {
            outcome: settle(answerOf(body), request.tools ?? []),
            tokens: tokenSum(
              [usage.input_tokens, usage.output_tokens],
              [usage.cache_creation_input_tokens, usage.cache_read_input_tokens]
            ),
          };
        }
      );
    },
    efforts: model.efforts,
    takes: model,
  };
}
