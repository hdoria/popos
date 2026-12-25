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

const anthropicSays = ({ text, calls = [], end = "done" }: Said) => ({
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

const geminiSays = ({ text, calls = [], end = "done" }: Said) => ({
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

const chatSays = ({ text, calls = [], end = "done" }: Said) => ({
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

const openaiSays = ({ text, calls = [], end = "done" }: Said) => ({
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

// The same answer in parts, as each provider that sends them says it.
const halves = (text: string): string[] => {
  const middle = Math.ceil(text.length / 2);
  return [text.slice(0, middle), text.slice(middle)];
};
const pieces = (args: Record<string, unknown>): string[] =>
  halves(JSON.stringify(args));

const blockDelta = (index: number, part: Record<string, unknown>): unknown => ({
  delta: part,
  index,
  type: "content_block_delta",
});

const blockOf = (
  index: number,
  content_block: Record<string, unknown>,
  parts: Record<string, unknown>[]
): unknown[] => [
  { content_block, index, type: "content_block_start" },
  ...parts.map((part) => blockDelta(index, part)),
  { index, type: "content_block_stop" },
];

const anthropicParts = (said: Said): unknown[] => {
  const { text, calls = [] } = said;
  const { stop_reason } = anthropicSays(said);
  const first = text === undefined ? 1 : 2;
  return [
    {
      message: {
        content: [],
        stop_reason: null,
        usage: {
          cache_read_input_tokens: 5,
          input_tokens: 10,
          output_tokens: 1,
        },
      },
      type: "message_start",
    },
    { type: "ping" },
    ...blockOf(0, { signature: "", thinking: "", type: "thinking" }, [
      { signature: "opaque", type: "signature_delta" },
    ]),
    ...(text === undefined
      ? []
      : blockOf(
          1,
          { text: "", type: "text" },
          halves(text).map((part) => ({ text: part, type: "text_delta" }))
        )),
    ...calls.flatMap((c, i) =>
      blockOf(
        first + i,
        { id: c.id, input: {}, name: c.name, type: "tool_use" },
        ["", ...pieces(c.args)].map((partial_json) => ({
          partial_json,
          type: "input_json_delta",
        }))
      )
    ),
    {
      delta: { stop_reason },
      type: "message_delta",
      usage: { input_tokens: null, output_tokens: 7 },
    },
    { type: "message_stop" },
  ];
};

const stepOf = (
  index: number,
  start: Record<string, unknown>,
  deltas: Record<string, unknown>[]
): unknown[] => [
  { event_type: "step.start", index, step: start },
  ...deltas.map((delta) => ({ delta, event_type: "step.delta", index })),
  { event_type: "step.stop", index },
];

const geminiParts = (said: Said): unknown[] => {
  const { text, calls = [] } = said;
  const { status, usage } = geminiSays(said);
  const first = text === undefined ? 1 : 2;
  return [
    { event_type: "interaction.created", interaction: { id: "i1" } },
    ...stepOf(0, { type: "thought" }, [
      { signature: "opaque", type: "thought_signature" },
    ]),
    ...(text === undefined
      ? []
      : stepOf(
          1,
          { type: "model_output" },
          halves(text).map((part) => ({ text: part, type: "text" }))
        )),
    ...calls.flatMap((c, i) =>
      stepOf(
        first + i,
        { arguments: {}, id: c.id, name: c.name, type: "function_call" },
        pieces(c.args).map((part) => ({
          arguments: part,
          type: "arguments_delta",
        }))
      )
    ),
    { event_type: "interaction.completed", interaction: { status, usage } },
  ];
};

const chunk = (delta: Record<string, unknown>): unknown => ({
  choices: [{ delta, finish_reason: null, index: 0 }],
});

const chatParts = (said: Said): unknown[] => {
  const { text, calls = [] } = said;
  const whole = chatSays(said);
  return [
    chunk({ content: null, role: "assistant" }),
    ...halves("opaque").map((part) => chunk({ reasoning_content: part })),
    ...halves(text ?? "")
      .filter((part) => part !== "")
      .map((part) => chunk({ content: part })),
    ...calls.flatMap((c, index) => [
      chunk({
        tool_calls: [
          {
            function: { arguments: "", name: c.name },
            id: c.id,
            index,
            type: "function",
          },
        ],
      }),
      ...pieces(c.args).map((part) =>
        chunk({ tool_calls: [{ function: { arguments: part }, index }] })
      ),
    ]),
    {
      choices: [
        { delta: {}, finish_reason: whole.choices[0]?.finish_reason, index: 0 },
      ],
    },
    // The count comes after the last choice.
    { choices: [], usage: whole.usage },
  ];
};

const openaiParts = (said: Said): unknown[] => {
  const response = openaiSays(said);
  return [
    { response: { status: "in_progress" }, type: "response.created" },
    ...halves(said.end === "refused" ? "" : (said.text ?? "")).map((delta) => ({
      delta,
      type: "response.output_text.delta",
    })),
    { response, type: `response.${response.status}` },
  ];
};

const PARTS: Partial<Record<AiProvider, (said: Said) => unknown[]>> = {
  anthropic: anthropicParts,
  gemini: geminiParts,
  openai: openaiParts,
};

export const partsSay = (provider: AiProvider, said: Said): unknown[] =>
  (PARTS[provider] ?? chatParts)(said);
