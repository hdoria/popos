// The providers that speak OpenAI's Chat Completions: OpenRouter, DeepSeek,
// Kimi (Moonshot AI), Z.ai and MiniMax. Same request everywhere but for what
// DIALECTS says of each, from its own documentation. A read round replays the
// assistant's message as it came, its reasoning included, then the results.
import type { AiModel, KeyProvider } from "../../shared/ai-providers";
import type { AgentEffort } from "../../shared/effort";
import { failedWith, piece } from "./event-stream";
import type { Parts } from "./event-stream";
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
  // How it is asked for an answer in parts, with the count of its tokens.
  // MiniMax doesn't document how a call to a tool comes in one: whole only.
  parts?: Record<string, unknown>;
  // It documents parallel_tool_calls.
  parallel?: true;
  // How it is told how much to think.
  effort: (thinks: boolean, effort: AgentEffort) => Record<string, unknown>;
}

const COUNTED = { stream: true, stream_options: { include_usage: true } };

const DIALECTS: Record<ChatProvider, Dialect> = {
  deepseek: {
    choices: "auto and none",
    // With thinking on, it refuses a tool round unless every earlier answer
    // comes back with its reasoning, which a conversation doesn't keep.
    effort: () => ({ thinking: { type: "disabled" } }),
    extra: {},
    limit: "max_tokens",
    parts: COUNTED,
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
    parts: COUNTED,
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
    parts: { stream: true },
    url: "https://openrouter.ai/api/v1/chat/completions",
  },
  zai: {
    choices: "auto",
    effort: (_thinks, effort) => ({ reasoning_effort: effort }),
    extra: {},
    limit: "max_tokens",
    parts: { stream: true },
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

const joined = (
  to: Record<string, unknown>,
  from: Record<string, unknown>,
  fields: readonly string[]
): void => {
  for (const field of fields) {
    if (typeof from[field] === "string") {
      to[field] = piece(to[field]) + from[field];
    }
  }
};

// OpenRouter's own record of the thinking: the pieces of one block follow each
// other, and what is encrypted comes whole.
function addReasoning(
  blocks: Record<string, unknown>[],
  part: Record<string, unknown>
): void {
  const last = blocks.at(-1);
  if (
    last === undefined ||
    last.type !== part.type ||
    last.index !== part.index ||
    !["reasoning.text", "reasoning.summary"].includes(String(part.type))
  ) {
    blocks.push({ ...part });
    return;
  }
  joined(last, part, ["summary", "text"]);
  for (const field of ["id", "signature"]) {
    if (typeof part[field] === "string") {
      last[field] = part[field];
    }
  }
}

const WORDS = ["content", "reasoning", "reasoning_content", "refusal"];
const wrote = (message: Record<string, unknown>): boolean =>
  WORDS.some((field) => piece(message[field]) !== "");

// The message put together from its deltas. The count comes with the last
// piece, beside the choice, or after it. One cut by an `error` has no end that
// ENDS knows.
function partsOf(): Parts {
  const message: Record<string, unknown> = { content: null, role: "assistant" };
  const calls: {
    fn: Record<string, unknown>;
    id: string;
    index: unknown;
  }[] = [];
  const reasoning: Record<string, unknown>[] = [];
  let end: unknown;
  let usage: unknown;
  const called = (part: Record<string, unknown>, at: number): void => {
    const index = part.index ?? at;
    const id = piece(part.id);
    let call = calls.findLast((c) => c.index === index);
    // Another id is another call, whatever its place.
    if (call === undefined || (id !== "" && call.id !== "" && id !== call.id)) {
      call = { fn: { arguments: "" }, id: "", index };
      calls.push(call);
    }
    call.id ||= id;
    const fn = isRecord(part.function) ? part.function : {};
    call.fn.name ??= fn.name;
    if (isRecord(fn.arguments)) {
      call.fn.arguments = fn.arguments;
    } else {
      joined(call.fn, fn, ["arguments"]);
    }
  };
  return {
    hear: (event) => {
      const [choice = {}] = records(event.choices);
      usage = event.usage ?? choice.usage ?? usage;
      end = choice.finish_reason ?? end;
      const delta = isRecord(choice.delta) ? choice.delta : {};
      joined(message, delta, WORDS);
      for (const part of records(delta.reasoning_details)) {
        addReasoning(reasoning, part);
      }
      for (const [at, part] of records(delta.tool_calls).entries()) {
        called(part, at);
      }
      if (isRecord(event.error)) {
        const begun = calls.length + reasoning.length > 0 || wrote(message);
        return failedWith(event.error.code, begun);
      }
      // The count may come after the end, so only [DONE] is the last.
      return "more";
    },
    said: () => piece(message.content),
    whole: () => ({
      choices: [
        {
          finish_reason: end,
          message: {
            ...message,
            ...(reasoning.length > 0 ? { reasoning_details: reasoning } : {}),
            ...(calls.length > 0
              ? {
                  tool_calls: calls.map(({ fn, id }) => ({
                    function: fn,
                    id,
                    type: "function",
                  })),
                }
              : {}),
          },
        },
      ],
      usage,
    }),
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
          ...(dialect.parts === undefined
            ? {}
            : {
                parts: {
                  asks: dialect.parts,
                  start: partsOf,
                  wrote: request.wrote,
                },
              }),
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
