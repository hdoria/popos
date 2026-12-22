// What each AI provider answers, in its own words, for tests that give their
// own transport (src/core/ai).
import type { HttpAnswer } from "../../src/core/ai/service";
import type { AiProvider } from "../../src/shared/ai-providers";

export const ok = (body: unknown): HttpAnswer => ({
  json: async () => body,
  status: 200,
});

// One answer in each provider's own words: its text, its calls and how it
// ended.
export interface Said {
  text?: string;
  calls?: { id: string; name: string; args: Record<string, unknown> }[];
  end?: "done" | "cut" | "refused" | "odd";
}

const anthropicSays = ({ text, calls = [], end = "done" }: Said): unknown => ({
  content: [
    { signature: "opaque", thinking: "", type: "thinking" },
    ...(text === undefined ? [] : [{ text, type: "text" }]),
    ...calls.map((c) => ({
      id: c.id,
      input: c.args,
      name: c.name,
      type: "tool_use",
    })),
  ],
  stop_reason: {
    cut: "max_tokens",
    done: calls.length > 0 ? "tool_use" : "end_turn",
    odd: "something_new",
    refused: "refusal",
  }[end],
  usage: { cache_read_input_tokens: 5, input_tokens: 10, output_tokens: 7 },
});

const geminiSays = ({ text, calls = [], end = "done" }: Said): unknown => ({
  status: {
    cut: "incomplete",
    done: calls.length > 0 ? "requires_action" : "completed",
    odd: "failed",
    refused: "failed",
  }[end],
  steps: [
    { signature: "opaque", type: "thought" },
    ...(text === undefined
      ? []
      : [{ content: [{ text, type: "text" }], type: "model_output" }]),
    ...calls.map((c) => ({
      arguments: c.args,
      id: c.id,
      name: c.name,
      type: "function_call",
    })),
  ],
  usage: { total_tokens: 22 },
});

const chatSays = ({ text, calls = [], end = "done" }: Said): unknown => ({
  choices: [
    {
      finish_reason: {
        cut: "length",
        done: calls.length > 0 ? "tool_calls" : "stop",
        odd: "something_new",
        refused: "content_filter",
      }[end],
      message: {
        content: text ?? null,
        reasoning_content: "opaque",
        role: "assistant",
        ...(calls.length > 0
          ? {
              tool_calls: calls.map((c) => ({
                function: { arguments: JSON.stringify(c.args), name: c.name },
                id: c.id,
                type: "function",
              })),
            }
          : {}),
      },
    },
  ],
  usage: { total_tokens: 22 },
});

const openaiSays = ({ text, calls = [], end = "done" }: Said): unknown => ({
  ...(end === "cut"
    ? { incomplete_details: { reason: "max_output_tokens" } }
    : {}),
  output: [
    { encrypted_content: "opaque", id: "r1", summary: [], type: "reasoning" },
    ...(text === undefined && end !== "refused"
      ? []
      : [
          {
            content: [
              end === "refused"
                ? { refusal: "no", type: "refusal" }
                : { text, type: "output_text" },
            ],
            role: "assistant",
            type: "message",
          },
        ]),
    ...calls.map((c) => ({
      arguments: JSON.stringify(c.args),
      call_id: c.id,
      name: c.name,
      type: "function_call",
    })),
  ],
  status: {
    cut: "incomplete",
    done: "completed",
    odd: "failed",
    refused: "completed",
  }[end],
  usage: { total_tokens: 22 },
});

const SAYS: Partial<Record<AiProvider, (said: Said) => unknown>> = {
  anthropic: anthropicSays,
  gemini: geminiSays,
  openai: openaiSays,
};

export const says = (provider: AiProvider, said: Said): HttpAnswer =>
  ok((SAYS[provider] ?? chatSays)(said));
