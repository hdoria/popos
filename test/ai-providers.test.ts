// Every AI provider behind the same contract (src/core/ai): what each is sent
// and how its answers, refusals, cuts and errors come back. The transports are
// the test's own: nothing here reaches a provider or uses a real key.

/* oxlint-disable no-await-in-loop -- one case at a time, so a failure names its own */
import { describe, expect, it } from "vitest";

import { checkKey, serviceFor } from "../src/core/ai/providers";
import type { KeyCheck } from "../src/core/ai/providers";
import { isRecord, records } from "../src/core/ai/service";
import type {
  HttpAnswer,
  Probe,
  ReplyRequest,
  Transport,
} from "../src/core/ai/service";
import { aiKeys } from "../src/core/postgres/ai-keys";
import { READ_TOOLS } from "../src/shared/agent-knowledge-tools";
import {
  AI_CATALOG,
  AI_PROVIDERS,
  aiChoice,
  aiKey,
} from "../src/shared/ai-providers";
import type { AiProvider } from "../src/shared/ai-providers";

const KEY = "test-key-that-opens-nothing-1234";
const WIKI = READ_TOOLS.wiki_read;
const PNG = Buffer.from("fictional picture");
const PDF = Buffer.from("fictional pdf");

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

const bodyOf = (text: string): Record<string, unknown> => {
  const body: unknown = JSON.parse(text);
  return isRecord(body) ? body : {};
};

const firstModel = (provider: AiProvider): string =>
  AI_CATALOG[provider].models[0].id;

function serving(
  provider: AiProvider,
  answer: (sent: Sent) => HttpAnswer | Promise<HttpAnswer>,
  model = firstModel(provider)
) {
  const sent: Sent[] = [];
  const transport: Transport = async (url, init) => {
    const one = {
      body: bodyOf(init.body),
      headers: init.headers,
      url,
    };
    sent.push(one);
    return await answer(one);
  };
  const service = serviceFor({ model, provider }, KEY, transport);
  if (service === undefined) {
    throw new Error(`no service for ${provider}`);
  }
  const ask = async (
    request: Partial<ReplyRequest> = {},
    signal = AbortSignal.timeout(5000)
  ) =>
    await service.reply(
      {
        input: [{ role: "user", text: "Hello" }],
        instructions: "Be brief.",
        maxOutputTokens: 500,
        ...request,
      },
      signal
    );
  return { ask, sent, service };
}

const ok = (body: unknown): HttpAnswer => ({
  json: async () => body,
  status: 200,
});

// One answer in each provider's own words: its text, its calls and how it
// ended.
interface Said {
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

const says = (provider: AiProvider, said: Said): HttpAnswer =>
  ok((SAYS[provider] ?? chatSays)(said));

const read = { args: { page: "Fruit" }, id: "call_1", name: WIKI.name };

describe.each(AI_PROVIDERS)("%s", (provider) => {
  it("sends the key only in a header, over HTTPS, and the model asked for", async () => {
    const { ask, sent, service } = serving(provider, () =>
      says(provider, { text: "Hi" })
    );
    await expect(ask()).resolves.toStrictEqual({
      cut: false,
      ok: true,
      text: "Hi",
      tokens: 22,
    });
    expect(service).toMatchObject({ model: firstModel(provider), provider });
    expect(sent).toHaveLength(1);
    const [only] = sent;
    expect(only?.url).toMatch(/^https:\/\//u);
    expect(only?.url).not.toContain(KEY);
    expect(JSON.stringify(only?.body)).not.toContain(KEY);
    expect(JSON.stringify(only?.headers)).toContain(KEY);
    expect(only?.body.model).toBe(firstModel(provider));
    expect(JSON.stringify(only?.body)).toContain("Be brief.");
  });

  it("goes on after one lookup with its own words back and the result", async () => {
    const { ask, sent } = serving(provider, () =>
      says(provider, sent.length === 1 ? { calls: [read] } : { text: "Pear" })
    );
    const first = await ask({ tools: [WIKI] });
    if (!first.ok || first.continuation === undefined) {
      throw new Error("the lookup did not go on");
    }
    expect(first.calls).toStrictEqual([
      { arguments: JSON.stringify(read.args), name: WIKI.name },
    ]);
    const reads = [{ ...first.continuation, output: '{"text":"a pear"}' }];
    await expect(ask({ reads })).resolves.toMatchObject({
      ok: true,
      text: "Pear",
    });
    const second = JSON.stringify(sent[1]?.body);
    for (const part of ["opaque", "call_1", "a pear"]) {
      expect(second).toContain(part);
    }
  });

  it("never turns several calls into something that goes on", async () => {
    const { ask } = serving(provider, () =>
      says(provider, { calls: [read, { ...read, id: "call_2" }] })
    );
    const answer = await ask({ tools: [WIKI] });
    expect(answer).toMatchObject({ ok: true });
    expect(answer).not.toHaveProperty("continuation");
    expect(answer.ok && answer.calls).toHaveLength(2);
  });

  it("ignores a call when no tool was offered", async () => {
    const { ask } = serving(provider, () => says(provider, { calls: [read] }));
    await expect(ask()).resolves.toMatchObject({ ok: false, reason: "empty" });
  });

  it("tells a cut, an empty, an odd and a refused answer apart", async () => {
    const outcome = async (said: Said) =>
      await serving(provider, () => says(provider, said)).ask();
    await expect(outcome({ end: "cut", text: "Half" })).resolves.toMatchObject({
      cut: true,
      text: "Half",
    });
    await expect(outcome({ end: "cut" })).resolves.toMatchObject({
      reason: "incomplete",
    });
    await expect(outcome({ text: "  " })).resolves.toMatchObject({
      reason: "empty",
    });
    await expect(outcome({ end: "odd", text: "Hm" })).resolves.toMatchObject({
      reason: "unavailable",
    });
    // Gemini documents no refusal of its own: it says the call failed.
    await expect(outcome({ end: "refused" })).resolves.toMatchObject({
      reason: provider === "gemini" ? "unavailable" : "refusal",
    });
  });

  it("turns errors into codes, tries once and repeats nothing it was told", async () => {
    const cases: [number, string][] = [
      [400, "rejected"],
      [401, "rejected"],
      [403, "rejected"],
      [429, "rate-limited"],
      [408, "unavailable"],
      [500, "unavailable"],
      [529, "unavailable"],
    ];
    for (const [status, reason] of cases) {
      const { ask, sent } = serving(provider, () => ({
        json: async () => ({ error: { message: `bad ${KEY}` } }),
        status,
      }));
      await expect(ask()).resolves.toStrictEqual({ ok: false, reason });
      expect(sent).toHaveLength(1);
    }
    const down = serving(provider, async () => {
      throw new Error(KEY);
    });
    await expect(down.ask()).resolves.toStrictEqual({
      ok: false,
      reason: "network",
    });
    const garbled = serving(provider, () => ({
      json: async () => {
        throw new Error(KEY);
      },
      status: 200,
    }));
    await expect(garbled.ask()).resolves.toStrictEqual({
      ok: false,
      reason: "unavailable",
    });
  });

  it("says a call that ran out of time is a timeout", async () => {
    const stop = new AbortController();
    const { ask } = serving(provider, async () => {
      stop.abort();
      throw new Error("aborted");
    });
    await expect(ask({}, stop.signal)).resolves.toStrictEqual({
      ok: false,
      reason: "timeout",
    });
  });

  it("leaves usage unknown when the provider does not report it", async () => {
    const { ask } = serving(provider, async () => {
      const whole = await says(provider, { text: "Hi" }).json();
      return ok({ ...(isRecord(whole) ? whole : {}), usage: undefined });
    });
    await expect(ask()).resolves.toStrictEqual({
      cut: false,
      ok: true,
      text: "Hi",
    });
  });

  it("sends each kind of file in the models that take it", async () => {
    for (const model of AI_CATALOG[provider].models) {
      const { ask, sent, service } = serving(
        provider,
        () => says(provider, { text: "Seen" }),
        model.id
      );
      expect(service.takes ?? { image: true, pdf: true }).toStrictEqual({
        image: model.images,
        pdf: model.pdfs,
      });
      const files = [
        ...(model.images
          ? [
              {
                data: PNG,
                kind: "image" as const,
                mime: "image/png",
                name: "a",
              },
            ]
          : []),
        ...(model.pdfs
          ? [
              {
                data: PDF,
                kind: "pdf" as const,
                mime: "application/pdf",
                name: "secret-name.pdf",
              },
            ]
          : []),
      ];
      await ask({ input: [{ files, role: "user", text: "Look" }] });
      const body = JSON.stringify(sent[0]?.body);
      expect(body.includes(PNG.toString("base64"))).toBe(model.images);
      expect(body.includes(PDF.toString("base64"))).toBe(model.pdfs);
    }
  });
});

describe("the conversation", () => {
  it("starts and ends with a person where the provider needs it", async () => {
    const { ask, sent } = serving("anthropic", () =>
      says("anthropic", { text: "Done" })
    );
    await ask({
      input: [
        { role: "assistant", text: "Earlier" },
        { role: "user", text: " " },
        { role: "assistant", text: "Later" },
      ],
    });
    expect(records(sent[0]?.body.messages).map((m) => m.role)).toStrictEqual([
      "user",
      "assistant",
      "assistant",
      "user",
    ]);
  });
});

const failedInside = async (status_code: number) =>
  await serving("minimax", () => ok({ base_resp: { status_code } })).ask();

describe("what one provider does its own way", () => {
  it("asks Anthropic for one tool at a time and strict arguments", async () => {
    const { ask, sent } = serving("anthropic", () =>
      says("anthropic", { text: "Hi" })
    );
    await ask({ tools: [WIKI] });
    expect(sent[0]?.body).toMatchObject({
      tool_choice: { disable_parallel_tool_use: true, type: "auto" },
      tools: [{ name: WIKI.name, strict: true }],
    });
  });

  it("keeps nothing at Google", async () => {
    const { ask, sent } = serving("gemini", () =>
      says("gemini", { text: "Hi" })
    );
    await ask();
    expect(sent[0]?.body.store).toBeFalsy();
  });

  it("lets OpenRouter use only providers that keep nothing", async () => {
    const { ask, sent } = serving("openrouter", () =>
      says("openrouter", { text: "Hi" })
    );
    await ask();
    expect(sent[0]?.body).toMatchObject({
      parallel_tool_calls: false,
      provider: { data_collection: "deny" },
    });
    const failed = serving("openrouter", () =>
      ok({ error: { code: 502, message: "down" } })
    );
    await expect(failed.ask()).resolves.toStrictEqual({
      ok: false,
      reason: "unavailable",
    });
  });

  it("reads the failure MiniMax puts inside a 200", async () => {
    await expect(failedInside(1002)).resolves.toStrictEqual({
      ok: false,
      reason: "rate-limited",
    });
    await expect(failedInside(1004)).resolves.toStrictEqual({
      ok: false,
      reason: "rejected",
    });
    await expect(failedInside(9999)).resolves.toStrictEqual({
      ok: false,
      reason: "unavailable",
    });
  });
});

const down: Probe = async () => {
  throw new Error("no route");
};

describe("a key", () => {
  it("opens only where it was sealed, unchanged and under the same server key", () => {
    const place = { provider: "gemini", row: "row-1" } as const;
    const server = Buffer.alloc(32, 1);
    const keys = aiKeys(server, "installation-a");
    const sealed = keys.seal(place, KEY);
    expect(sealed).not.toContain(KEY);
    expect(keys.seal(place, KEY)).not.toBe(sealed);
    expect(aiKeys(server, "installation-a").open(place, sealed)).toBe(KEY);
    const flipped = `${sealed.slice(0, 20)}${sealed[20] === "A" ? "B" : "A"}${sealed.slice(21)}`;
    const elsewhere = [
      keys.open({ ...place, provider: "openai" }, sealed),
      keys.open({ ...place, row: "row-2" }, sealed),
      aiKeys(server, "installation-b").open(place, sealed),
      aiKeys(Buffer.alloc(32, 2), "installation-a").open(place, sealed),
      keys.open(place, flipped),
      keys.open(place, sealed.slice(0, -4)),
      keys.open(place, "v1."),
      keys.open(place, ""),
    ];
    expect(elsewhere.filter((key) => key !== undefined)).toStrictEqual([]);
    expect(() => aiKeys(Buffer.alloc(16), "installation-a")).toThrow(
      "the server key must be 32 bytes"
    );
  });

  it("is checked with a request that generates nothing", async () => {
    const answers: [number, KeyCheck][] = [
      [200, "ok"],
      [400, "refused"],
      [401, "refused"],
      [403, "refused"],
      [429, "unreachable"],
      [500, "unreachable"],
    ];
    for (const provider of AI_PROVIDERS) {
      for (const [status, found] of answers) {
        const urls: string[] = [];
        const probe: Probe = async (url, init) => {
          urls.push(url);
          expect(JSON.stringify(init.headers)).toContain(KEY);
          expect(init.body ?? "").not.toContain(KEY);
          return { status };
        };
        const signal = AbortSignal.timeout(5000);
        await expect(checkKey(provider, KEY, signal, probe)).resolves.toBe(
          found
        );
        expect(urls).toHaveLength(1);
        expect(urls[0]).toMatch(/^https:\/\//u);
        expect(urls[0]).not.toContain(KEY);
      }
    }
    const signal = AbortSignal.timeout(5000);
    await expect(checkKey("openai", KEY, signal, down)).resolves.toBe(
      "unreachable"
    );
  });

  it("is taken only whole and printable, and a choice only from the list", () => {
    expect(aiKey(`  ${KEY}\n`)).toBe(KEY);
    for (const bad of [
      "",
      "short",
      `${KEY} x`,
      `${KEY}\nx`,
      "é".repeat(20),
      7,
    ]) {
      expect(aiKey(bad)).toBeUndefined();
    }
    const model = firstModel("gemini");
    expect(aiChoice({ model, provider: "gemini" })).toBeDefined();
    for (const bad of [
      null,
      "gemini",
      { model, provider: "openai" },
      { model: "made-up", provider: "gemini" },
      { model, provider: "gemini", url: "https://example.com" },
    ]) {
      expect(aiChoice(bad)).toBeUndefined();
    }
  });
});
