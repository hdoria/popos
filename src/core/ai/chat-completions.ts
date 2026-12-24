// The providers that speak OpenAI's Chat Completions: OpenRouter, DeepSeek,
// Kimi (Moonshot AI), Z.ai and MiniMax. Same request everywhere but for what
// DIALECTS says of each, from its own documentation. A read round replays the
// assistant's message as it came, its reasoning included, then the results.
import type { AiModel, KeyProvider } from "../../shared/ai-providers";
import type { AgentEffort } from "../../shared/effort";
import {
  exchange,
  isRecord,
  records,
  replayedTools,
  roomyLimit,
  settle,
  severalAtOnce,
  turnsOf,
  wordIn,
} from "./service";
import type {
  AgentService,
  Answer,
  ReplyOutcome,
  ReplyRequest,
  ReplyTurn,
  ServiceFailure,
  Transport,
} from "./service";

export type ChatProvider = Exclude<
  KeyProvider,
  "openai" | "anthropic" | "gemini"
>;

interface Dialect {
  url: string;
  // The name of the output limit.
  limit: "max_tokens" | "max_completion_tokens";
  // The tool_choice values it documents. Where a round can't define tools and
  // call none, it defines none.
  choices: "auto and none" | "auto" | "none documented";
  // What else goes in every request.
  extra: Record<string, unknown>;
  // It documents parallel_tool_calls.
  parallel?: true;
  // How it is told how much to think.
  effort: (thinks: boolean, effort: AgentEffort) => Record<string, unknown>;
}

const DIALECTS: Record<ChatProvider, Dialect> = {
  deepseek: {
    choices: "auto and none",
    // With thinking on, it refuses a tool round unless every earlier answer
    // comes back with its reasoning, which a conversation doesn't keep.
    effort: () => ({ thinking: { type: "disabled" } }),
    extra: {},
    limit: "max_tokens",
    url: "https://api.deepseek.com/chat/completions",
  },
  minimax: {
    choices: "none documented",
    effort: (_thinks, effort) => ({ reasoning_effort: effort }),
    extra: {},
    limit: "max_completion_tokens",
    url: "https://api.minimax.io/v1/chat/completions",
  },
  moonshot: {
    choices: "auto and none",
    effort: (_thinks, effort) => ({ reasoning_effort: effort }),
    extra: {},
    limit: "max_completion_tokens",
    url: "https://api.moonshot.ai/v1/chat/completions",
  },
  openrouter: {
    choices: "auto and none",
    // A model on the list that doesn't think takes "none".
    effort: (thinks, effort) => ({
      reasoning: { effort: thinks ? effort : "none" },
    }),
    // Only to providers behind it that don't keep what they are sent, and a
    // PDF only to the model itself, never to a separate reader.
    extra: {
      plugins: [{ id: "file-parser", pdf: { engine: "native" } }],
      provider: { data_collection: "deny" },
    },
    limit: "max_tokens",
    parallel: true,
    url: "https://openrouter.ai/api/v1/chat/completions",
  },
  zai: {
    choices: "auto",
    effort: (_thinks, effort) => ({ reasoning_effort: effort }),
    extra: {},
    limit: "max_tokens",
    url: "https://api.z.ai/api/paas/v4/chat/completions",
  },
};

const messageOf = (t: ReplyTurn): unknown => {
  const files = (t.files ?? []).map((f, i) => {
    const data = `data:${f.kind === "image" ? f.mime : "application/pdf"};base64,${f.data.toString("base64")}`;
    return f.kind === "image"
      ? { image_url: { url: data }, type: "image_url" }
      : {
          file: { file_data: data, filename: `document-${i + 1}.pdf` },
          type: "file",
        };
  });
  return {
    content:
      files.length > 0 ? [{ text: t.text, type: "text" }, ...files] : t.text,
    role: t.role,
  };
};

const callNames = (items: unknown[]): unknown[] =>
  records(items)
    .flatMap((m) => records(m.tool_calls))
    .map((c) => (isRecord(c.function) ? c.function.name : undefined));

function toolsOf(
  request: ReplyRequest,
  dialect: Dialect
): Record<string, unknown> {
  const offered = request.tools ?? [];
  const replayed =
    dialect.choices === "auto and none"
      ? replayedTools((request.reads ?? []).flatMap((r) => callNames(r.items)))
      : [];
  const tools = offered.length > 0 ? offered : replayed;
  if (tools.length === 0) {
    return {};
  }
  return {
    ...(dialect.choices === "none documented"
      ? {}
      : { tool_choice: offered.length > 0 ? "auto" : "none" }),
    ...(dialect.parallel === true
      ? { parallel_tool_calls: severalAtOnce(offered) }
      : {}),
    tools: tools.map((t) => ({
      function: {
        description: t.description,
        name: t.name,
        parameters: t.parameters,
      },
      type: "function",
    })),
  };
}

const ENDS: Record<string, Answer["end"]> = {
  content_filter: "refused",
  length: "cut",
  model_context_window_exceeded: "cut",
  sensitive: "refused",
  stop: "completed",
  tool_calls: "completed",
};

// MiniMax says what failed inside an HTTP 200.
const BASE_FAILURES: Record<string, ServiceFailure> = {
  1002: "rate-limited",
  1004: "rejected",
  1008: "rejected",
  1027: "refusal",
  1039: "incomplete",
  2013: "rejected",
  2049: "rejected",
};

function failureOf(
  provider: ChatProvider,
  body: Record<string, unknown>
): ReplyOutcome | undefined {
  if (provider === "minimax" && isRecord(body.base_resp)) {
    const code = Number(body.base_resp.status_code ?? 0);
    if (code !== 0) {
      const reason = wordIn(BASE_FAILURES, code) ?? "unavailable";
      return { ok: false, reason };
    }
  }
  // OpenRouter does the same for the provider behind it.
  return isRecord(body.error)
    ? { ok: false, reason: "unavailable" }
    : undefined;
}

function answerOf(body: Record<string, unknown>): Answer {
  const choice = records(body.choices)[0] ?? {};
  const message = isRecord(choice.message) ? choice.message : {};
  const refused = typeof message.refusal === "string" && message.refusal !== "";
  const text = typeof message.content === "string" ? message.content : "";
  return {
    calls: (Array.isArray(message.tool_calls) ? message.tool_calls : []).map(
      (raw: unknown) => {
        const call = isRecord(raw) ? raw : {};
        const fn = isRecord(call.function) ? call.function : {};
        return { arguments: fn.arguments, id: call.id, name: fn.name };
      }
    ),
    end:
      refused && text === ""
        ? "refused"
        : (wordIn(ENDS, choice.finish_reason) ?? "failed"),
    items: [message],
    text,
  };
}

export function chatService(
  provider: ChatProvider,
  key: string,
  model: AiModel,
  transport: Transport
): AgentService {
  const dialect = DIALECTS[provider];
  return {
    model: model.id,
    provider,
    async reply(request, signal) {
      return await exchange(
        transport,
        {
          body: {
            ...dialect.extra,
            ...dialect.effort(model.thinks, request.effort ?? "low"),
            [dialect.limit]: model.thinks
              ? roomyLimit(request)
              : request.maxOutputTokens,
            messages: [
              { content: request.instructions, role: "system" },
              ...turnsOf(request).map(messageOf),
              ...(request.reads ?? []).flatMap((r) => [
                ...r.items,
                ...r.results.map(({ callId, output }) => ({
                  content: output,
                  role: "tool",
                  tool_call_id: callId,
                })),
              ]),
            ],
            model: model.id,
            stream: false,
            ...toolsOf(request, dialect),
          },
          headers: { authorization: `Bearer ${key}` },
          url: dialect.url,
        },
        signal,
        (raw) => {
          const body = isRecord(raw) ? raw : {};
          return {
            outcome:
              failureOf(provider, body) ??
              settle(answerOf(body), request.tools ?? []),
            tokens: isRecord(body.usage) ? body.usage.total_tokens : undefined,
          };
        }
      );
    },
    efforts: model.efforts,
    takes: model,
  };
}
