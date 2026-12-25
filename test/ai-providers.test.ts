// Every AI provider behind the same contract (src/core/ai): what each is sent
// and how its answers, refusals, cuts and errors come back. The transports are
// the test's own: nothing here reaches a provider or uses a real key.

/* oxlint-disable no-await-in-loop -- one case at a time, so a failure names its own */
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { RequestListener } from "node:http";
import { createServer as createSecureServer } from "node:https";

import { describe, expect, it, onTestFinished } from "vitest";

import { eventsOf } from "../src/core/ai/event-stream";
import { checkKey, serviceFor } from "../src/core/ai/providers";
import type { KeyCheck } from "../src/core/ai/providers";
import { fetchTransport, isRecord, records } from "../src/core/ai/service";
import type {
  HttpAnswer,
  Probe,
  ReadContinuation,
  ReadExchange,
  ReplyRequest,
  Transport,
} from "../src/core/ai/service";
import { aiKeys } from "../src/core/postgres/ai-keys";
import { READ_TOOLS } from "../src/shared/agent-knowledge-tools";
import { SERVICE_TOOLS, serviceCall } from "../src/shared/agent-service-tools";
import {
  AI_CATALOG,
  KEY_PROVIDERS,
  aiChoice,
  aiKey,
  filesRefusal,
  modelOf,
} from "../src/shared/ai-providers";
import type { KeyProvider } from "../src/shared/ai-providers";
import { TOOL_SPECS } from "../src/shared/tool-approvals";
import { ok, partsSay, says } from "./helpers/provider-answers";
import type { Said } from "./helpers/provider-answers";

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

const firstModel = (provider: KeyProvider): string =>
  AI_CATALOG[provider].models[0].id;

function serving(
  provider: KeyProvider,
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

const read = { args: { page: "Fruit" }, id: "call_1", name: WIKI.name };

const resultsFor = (
  { callIds, items }: ReadContinuation,
  outputs: string[]
): ReadExchange => ({
  items,
  results: callIds.map((callId, i) => ({ callId, output: outputs[i] ?? "" })),
});

// Each result a request carries, in its provider's own words: the call it
// belongs to, what it says and, where one is given, the name of the tool.
const resultsIn = (body: Record<string, unknown> = {}): unknown[][] => {
  const messages = records(body.messages);
  return [
    ...records(messages.at(-1)?.content),
    ...messages.filter((m) => m.role === "tool"),
    ...records(body.input).filter((i) =>
      ["function_call_output", "function_result"].includes(String(i.type))
    ),
  ].map((r) => [
    r.tool_use_id ?? r.tool_call_id ?? r.call_id,
    r.output ?? r.content ?? records(r.result)[0]?.text,
    ...(typeof r.name === "string" ? [r.name] : []),
  ]);
};

describe.each(KEY_PROVIDERS)("%s", (provider) => {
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
    const reads = [resultsFor(first.continuation, ['{"text":"a pear"}'])];
    await expect(ask({ reads })).resolves.toMatchObject({
      ok: true,
      text: "Pear",
    });
    const second = JSON.stringify(sent[1]?.body);
    for (const part of ["opaque", "call_1", "a pear"]) {
      expect(second).toContain(part);
    }
  });

  it("takes a connected service's tools in strict formats and goes on from them", async () => {
    const args = {
      arguments: '{"id":7}',
      service: "Tracker",
      tool: "read_issue",
    };
    const { ask, sent } = serving(provider, () =>
      says(
        provider,
        sent.length === 1
          ? { calls: [{ args, id: "call_9", name: "service_read" }] }
          : { text: "Found" }
      )
    );
    const tools = Object.values(SERVICE_TOOLS);
    const first = await ask({ tools });
    if (!first.ok || first.continuation === undefined) {
      throw new Error("the reading did not go on");
    }
    expect(serviceCall(first.calls ?? [], ["service_read"])).toStrictEqual({
      arguments: { id: 7 },
      name: "service_read",
      service: "Tracker",
      tool: "read_issue",
    });
    const reads = [resultsFor(first.continuation, ['{"said":"seven"}'])];
    await expect(ask({ reads, tools })).resolves.toMatchObject({
      ok: true,
      text: "Found",
    });
    expect(JSON.stringify(sent[1]?.body)).toContain("seven");
  });

  it("goes on after several lookups with each result tied to its own call", async () => {
    // Out of order, as a provider may send them.
    const calls = [
      { args: { page: "Fruit" }, id: "call_3", name: WIKI.name },
      { args: { query: "tree" }, id: "call_1", name: "wiki_search" },
      { args: { page: "Seeds" }, id: "call_2", name: WIKI.name },
    ];
    const { ask, sent } = serving(provider, () =>
      says(provider, sent.length === 1 ? { calls } : { text: "Pear" })
    );
    const first = await ask({ tools: [WIKI, READ_TOOLS.wiki_search] });
    if (!first.ok || first.continuation === undefined) {
      throw new Error("the lookups did not go on");
    }
    expect(first.calls?.map((c) => c.name)).toStrictEqual(
      calls.map((c) => c.name)
    );
    expect(first.continuation.callIds).toStrictEqual(calls.map((c) => c.id));
    const reads = [
      resultsFor(first.continuation, ["the fruit", "the tree", "the seeds"]),
    ];
    await expect(ask({ reads })).resolves.toMatchObject({ text: "Pear" });
    const named = (name: string): string[] =>
      provider === "gemini" ? [name] : [];
    expect(resultsIn(sent[1]?.body)).toStrictEqual([
      ["call_3", "the fruit", ...named(WIKI.name)],
      ["call_1", "the tree", ...named("wiki_search")],
      ["call_2", "the seeds", ...named(WIKI.name)],
    ]);
  });

  it("goes nowhere with calls it can't tell apart", async () => {
    for (const id of ["call_1", "", "call\n2"]) {
      const { ask } = serving(provider, () =>
        says(provider, { calls: [read, { ...read, id }] })
      );
      const answer = await ask({ tools: [WIKI] });
      expect(answer).toMatchObject({ ok: true });
      expect(answer).not.toHaveProperty("continuation");
      expect(answer.ok && answer.calls).toHaveLength(2);
    }
  });

  it("gives back several calls that each go alone, and never one of them", async () => {
    const propose = {
      args: { arguments: "{}", service: "Tracker", tool: "close" },
      name: "service_propose",
    };
    const { ask } = serving(provider, () =>
      says(provider, {
        calls: [
          { ...propose, id: "call_1" },
          { ...propose, id: "call_2" },
        ],
      })
    );
    const answer = await ask({ tools: [SERVICE_TOOLS.service_propose] });
    expect(answer.ok && answer.calls).toHaveLength(2);
    expect(answer.ok && answer.continuation?.callIds).toHaveLength(2);
    // Nor the only one of them that was offered.
    const odd = serving(provider, () =>
      says(provider, {
        calls: [
          { args: { title: "Call" }, id: "call_1", name: "create_task" },
          { args: {}, id: "call_2", name: "close_everything" },
        ],
        text: "It is on your list",
      })
    );
    await expect(
      odd.ask({ tools: [TOOL_SPECS.create_task] })
    ).resolves.toMatchObject({
      calls: [{ name: "create_task" }, { name: "close_everything" }],
      continuation: { callIds: ["call_1", "call_2"] },
    });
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

  it("says what a cut answer had called for, and gives back none of it", async () => {
    const propose = {
      args: { title: "Call the supplier" },
      id: "call_1",
      name: "create_task",
    };
    const text = "Done, it is on your list";
    const outcome = async (
      said: Said,
      tools = [TOOL_SPECS.create_task, WIKI]
    ) =>
      await serving(provider, () => says(provider, said)).ask(
        tools.length === 0 ? {} : { tools }
      );
    const cut = await outcome({ calls: [propose, read], end: "cut", text });
    expect(cut).toMatchObject({
      cut: true,
      dropped: ["create_task", WIKI.name],
      ok: true,
      text,
    });
    // Its arguments may be half of what they were.
    expect(cut).not.toHaveProperty("calls");
    expect(cut).not.toHaveProperty("continuation");
    // With no call, or with no tool to call, it is any other cut answer.
    for (const plain of [
      await outcome({ end: "cut", text }),
      await outcome({ calls: [propose], end: "cut", text }, []),
    ]) {
      expect(plain).toMatchObject({ cut: true, ok: true, text });
      expect(plain).not.toHaveProperty("dropped");
    }
    // One whose name can't be read was called for all the same.
    const unread = await Promise.all(
      [{ name: undefined }, { name: null }, { name: 7 }].map(
        async (unnamed: object) =>
          await outcome({
            calls: [{ ...propose, ...unnamed }],
            end: "cut",
            text,
          })
      )
    );
    for (const one of unread) {
      expect(one).toMatchObject({ cut: true, dropped: [""], text });
    }
    // With no words either, there is nothing to say of it.
    await expect(
      outcome({ calls: [propose], end: "cut" })
    ).resolves.toMatchObject({ ok: false, reason: "incomplete" });
  });

  it("turns errors into codes, tries once and repeats nothing it was told", async () => {
    // Whether its own failure is what it says: a gateway's word, or a 408, may
    // come after the model began.
    const cases: [number, string, boolean?][] = [
      [400, "rejected"],
      [401, "rejected"],
      [403, "rejected"],
      [429, "rate-limited"],
      [408, "unavailable"],
      [502, "unavailable"],
      [504, "unavailable"],
      [524, "unavailable"],
      [500, "unavailable", true],
      [503, "unavailable", true],
      [529, "unavailable", true],
    ];
    for (const [status, reason, unbilled] of cases) {
      const { ask, sent } = serving(provider, () => ({
        json: async () => ({ error: { message: `bad ${KEY}` } }),
        status,
      }));
      await expect(ask()).resolves.toStrictEqual({
        ok: false,
        reason,
        ...(unbilled === undefined ? {} : { unbilled }),
      });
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

  it("takes no name every object has for the end of an answer", async () => {
    for (const end of ["constructor", "toString", "__proto__"]) {
      const { ask } = serving(provider, async () => {
        const whole = await says(provider, { text: "Hi" }).json();
        const [choice] = isRecord(whole) ? records(whole.choices) : [];
        return ok({
          ...(isRecord(whole) ? whole : {}),
          choices: [{ ...choice, finish_reason: end }],
          status: end,
          stop_reason: end,
        });
      });
      await expect(ask()).resolves.toMatchObject({
        ok: false,
        reason: "unavailable",
      });
    }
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
      expect(service.takes ?? { images: true, pdfs: true }).toMatchObject({
        images: model.images,
        pdfs: model.pdfs,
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

const failedInside = async (status_code: unknown) =>
  await serving("minimax", () => ok({ base_resp: { status_code } })).ask();

describe("what one provider does its own way", () => {
  it("asks Anthropic for strict arguments, and one tool at a time where none just reads", async () => {
    const { ask, sent } = serving("anthropic", () =>
      says("anthropic", { text: "Hi" })
    );
    await ask({ tools: [WIKI] });
    await ask({ tools: [SERVICE_TOOLS.service_propose] });
    expect(sent[0]?.body).toMatchObject({
      tool_choice: { disable_parallel_tool_use: false, type: "auto" },
      tools: [{ name: WIKI.name, strict: true }],
    });
    expect(sent[1]?.body.tool_choice).toStrictEqual({
      disable_parallel_tool_use: true,
      type: "auto",
    });
  });

  it("keeps nothing at Google", async () => {
    const { ask, sent } = serving("gemini", () =>
      says("gemini", { text: "Hi" })
    );
    await ask();
    expect(sent[0]?.body.store).toBeFalsy();
  });

  it("asks OpenAI for several calls at once only where a tool just reads", async () => {
    const { ask, sent } = serving("openai", () =>
      says("openai", { text: "Hi" })
    );
    const { service_propose, service_tools } = SERVICE_TOOLS;
    await ask({ tools: [WIKI] });
    await ask({ tools: [service_propose] });
    await ask({ tools: [service_propose, service_tools] });
    expect(sent.map((s) => s.body.parallel_tool_calls)).toStrictEqual([
      true,
      false,
      true,
    ]);
  });

  it("keeps the words of a cut answer whose call OpenAI marks as unfinished", async () => {
    const { ask } = serving("openai", () =>
      ok({
        output: [
          {
            content: [{ text: "Done, every day at nine", type: "output_text" }],
            type: "message",
          },
          {
            arguments: '{"name":"Pri',
            call_id: "call_1",
            name: "create_routine",
            status: "incomplete",
            type: "function_call",
          },
        ],
        status: "incomplete",
      })
    );
    await expect(
      ask({ tools: [TOOL_SPECS.create_routine] })
    ).resolves.toStrictEqual({
      cut: true,
      dropped: ["create_routine"],
      ok: true,
      text: "Done, every day at nine",
    });
  });

  it("lets OpenRouter use only providers that keep nothing", async () => {
    const { ask, sent } = serving("openrouter", () =>
      says("openrouter", { text: "Hi" })
    );
    await ask();
    await ask({ tools: [WIKI] });
    await ask({ tools: [SERVICE_TOOLS.service_propose] });
    for (const { body } of sent) {
      expect(body).toMatchObject({ provider: { data_collection: "deny" } });
    }
    // One call at a time where none of the tools just reads.
    expect(sent.map((s) => s.body.parallel_tool_calls)).toStrictEqual([
      undefined,
      true,
      false,
    ]);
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
    await expect(failedInside(2049)).resolves.toStrictEqual({
      ok: false,
      reason: "rejected",
    });
    for (const odd of [9999, "constructor"]) {
      await expect(failedInside(odd)).resolves.toStrictEqual({
        ok: false,
        reason: "unavailable",
      });
    }
  });

  it("asks a model behind OpenRouter only for an effort it lists", async () => {
    for (const { id } of AI_CATALOG.openrouter.models) {
      const { ask, sent } = serving(
        "openrouter",
        () => says("openrouter", { text: "Hi" }),
        id
      );
      await ask();
      // Mistral Large 4 lists only "high" and "none".
      const effort = id.startsWith("mistralai/") ? "none" : "low";
      expect(sent[0]?.body).toMatchObject({
        max_tokens: effort === "none" ? 500 : 4596,
        reasoning: { effort },
      });
    }
  });
});

const picture = (mime: string, size = 1000) => ({
  kind: "image" as const,
  mime,
  size,
});
const refusalOf = (
  provider: KeyProvider,
  model: string,
  ...files: Parameters<typeof filesRefusal>[1][number][]
) => filesRefusal(modelOf({ model, provider }), files);

describe("the pictures a model takes", () => {
  it("are held to the formats and the size its provider documents", () => {
    for (const [provider, model] of [
      ["zai", "glm-5.4"],
      ["openrouter", "z-ai/glm-5.4"],
    ] as const) {
      expect(
        refusalOf(
          provider,
          model,
          picture("image/png"),
          picture("image/jpeg", 4_999_999)
        )
      ).toBeUndefined();
      for (const mime of ["image/gif", "image/webp"]) {
        expect(
          refusalOf(provider, model, picture("image/png"), picture(mime))
        ).toBe("format");
      }
      expect(refusalOf(provider, model, picture("image/png", 5_000_000))).toBe(
        "size"
      );
    }
    const grok = ["openrouter", "x-ai/grok-4.7"] as const;
    expect(refusalOf(...grok, picture("image/gif"))).toBe("format");
    expect(refusalOf(...grok, picture("image/webp"))).toBeUndefined();
    expect(
      refusalOf(
        "anthropic",
        "claude-sonnet-5-6",
        picture("image/gif", 5_242_880)
      )
    ).toBeUndefined();
    expect(refusalOf("zai", "glm-5.3", picture("image/png"))).toBe("kind");
    expect(
      refusalOf("zai", "glm-5.4", {
        kind: "pdf",
        mime: "application/pdf",
        size: 10,
      })
    ).toBe("kind");
  });
});

// A server of the test's own on this machine, and how a call reaches it.
const reaching = async (listener: RequestListener): Promise<string> => {
  const server = createServer(listener);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("no port");
  }
  return `http://127.0.0.1:${address.port}`;
};

const post = async (url: string): Promise<HttpAnswer> =>
  await fetchTransport(url, {
    body: "{}",
    headers: { authorization: `Bearer ${KEY}` },
    method: "POST",
    signal: AbortSignal.timeout(20_000),
  });

const MB = 1024 * 1024;

// Sends for as long as someone reads, and counts what went.
const endless = async (status = 200) => {
  const counted = { closed: false, sent: 0 };
  const url = await reaching((_req, res) => {
    const piece = Buffer.alloc(MB / 4, " ");
    res.writeHead(status, { "content-type": "application/json" });
    res.on("close", () => {
      counted.closed = true;
    });
    const more = (): void => {
      while (!res.destroyed && counted.sent < 200 * MB) {
        counted.sent += piece.length;
        if (!res.write(piece)) {
          res.once("drain", more);
          return;
        }
      }
      res.end();
    };
    more();
  });
  return { counted, url };
};

// One question to a service whose address is `url`.
const asking = async (url: string): Promise<unknown> =>
  await serviceFor(
    { model: firstModel("anthropic"), provider: "anthropic" },
    KEY,
    async (_url, init) => await fetchTransport(url, init)
  )?.reply(
    {
      input: [{ role: "user", text: "Hello" }],
      instructions: "Be brief.",
      maxOutputTokens: 500,
    },
    AbortSignal.timeout(20_000)
  );

describe("the way out", () => {
  it("never follows a redirect, nor takes the key along", async () => {
    const asked: string[] = [];
    const url = await reaching((req, res) => {
      asked.push(req.url ?? "");
      if (req.url === "/elsewhere") {
        res.end("{}");
      } else {
        res.writeHead(307, { location: "/elsewhere" }).end();
      }
    });
    await expect(post(url)).rejects.toThrow("fetch failed");
    expect(asked).toStrictEqual(["/"]);
  });

  it("reads an answer whole, however it was cut on the way", async () => {
    const body = Buffer.from(JSON.stringify({ text: "maçã" }));
    const url = await reaching((_req, res) => {
      const middle = body.indexOf("ç") + 1;
      res.write(body.subarray(0, middle));
      setTimeout(() => {
        res.end(body.subarray(middle));
      }, 20);
    });
    const answer = await post(url);
    await expect(answer.json()).resolves.toStrictEqual({ text: "maçã" });
  });

  it("stops reading an answer that has no end", async () => {
    const { counted, url } = await endless();
    const service = serviceFor(
      { model: firstModel("anthropic"), provider: "anthropic" },
      KEY,
      async (_url, init) => await fetchTransport(url, init)
    );
    await expect(
      service?.reply(
        {
          input: [{ role: "user", text: "Hello" }],
          instructions: "Be brief.",
          maxOutputTokens: 500,
        },
        AbortSignal.timeout(20_000)
      )
    ).resolves.toStrictEqual({ ok: false, reason: "unavailable" });
    await expect.poll(() => counted.closed).toBeTruthy();
    expect(counted.sent).toBeLessThan(40 * MB);
  });

  // Whoever keeps count of what was used needs to know: src/core/postgres/ai-limit.ts.
  it("says when a request never arrived, and nothing of one cut in the middle", async () => {
    // Nobody listens on the port of a server that has closed.
    const closed = createServer();
    closed.listen(0, "127.0.0.1");
    await once(closed, "listening");
    const address = closed.address();
    closed.close();
    await once(closed, "close");
    if (address === null || typeof address === "string") {
      throw new Error("no port");
    }
    const never = { ok: false, reason: "network", unsent: true };
    // The second name has two addresses on most machines, and fails at both.
    for (const host of ["127.0.0.1", "localhost"]) {
      await expect(
        asking(`http://${host}:${address.port}`)
      ).resolves.toStrictEqual(never);
    }

    let arrived = 0;
    // Its certificate is nobody's: the connection ends before the request.
    const unknown = createSecureServer(
      {
        cert: readFileSync("test/fixtures/test-root.crt"),
        key: readFileSync("test/fixtures/test-root.key"),
      },
      () => {
        arrived += 1;
      }
    );
    unknown.listen(0, "127.0.0.1");
    await once(unknown, "listening");
    const secure = unknown.address();
    if (secure === null || typeof secure === "string") {
      throw new Error("no port");
    }
    await expect(
      asking(`https://127.0.0.1:${secure.port}`)
    ).resolves.toStrictEqual(never);
    unknown.close();
    expect(arrived).toBe(0);

    const cut = await reaching((req) => {
      arrived += 1;
      req.socket.destroy();
    });
    await expect(asking(cut)).resolves.toStrictEqual({
      ok: false,
      reason: "network",
    });
    expect(arrived).toBe(1);
  });

  it("drops the body of an error and of a check", async () => {
    const failing = await endless(500);
    const service = serviceFor(
      { model: firstModel("anthropic"), provider: "anthropic" },
      KEY,
      async (_url, init) => await fetchTransport(failing.url, init)
    );
    await service?.reply(
      {
        input: [{ role: "user", text: "Hello" }],
        instructions: "Be brief.",
        maxOutputTokens: 500,
      },
      AbortSignal.timeout(20_000)
    );
    await expect.poll(() => failing.counted.closed).toBeTruthy();
    const { counted, url } = await endless();
    await expect(
      checkKey(
        "anthropic",
        KEY,
        AbortSignal.timeout(20_000),
        async (_url, init) => await fetchTransport(url, init)
      )
    ).resolves.toBe("ok");
    await expect.poll(() => counted.closed).toBeTruthy();
    expect(failing.counted.sent + counted.sent).toBeLessThan(40 * MB);
  });
});

// A provider that sends these events, with its bytes cut where no letter or
// line ends, and what each request asked for.
const streaming = async (
  provider: KeyProvider,
  events: unknown[],
  { done = true, line = "\n" } = {}
) => {
  const bodies: Record<string, unknown>[] = [];
  const url = await reaching((req, res) => {
    let body = "";
    req.setEncoding("utf-8");
    req.on("data", (part: string) => {
      body += part;
    });
    req.on("end", () => {
      bodies.push(bodyOf(body));
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
      });
      const said = [
        `: PROCESSING${line}${line}`,
        ...events.map(
          (event) =>
            `event: x${line}data: ${JSON.stringify(event)}${line}${line}`
        ),
        ...(done ? [`data: [DONE]${line}${line}`] : []),
      ].join("");
      const bytes = Buffer.from(said);
      const next = (from: number): void => {
        if (from >= bytes.length) {
          res.end();
          return;
        }
        res.write(bytes.subarray(from, from + 61), () => {
          setImmediate(next, from + 61);
        });
      };
      next(0);
    });
  });
  const { ask } = serving(
    provider,
    async ({ body, headers }) =>
      await fetchTransport(url, {
        body: JSON.stringify(body),
        headers,
        method: "POST",
        signal: AbortSignal.timeout(20_000),
      })
  );
  const told: string[] = [];
  const hear = async (request: Partial<ReplyRequest> = {}) =>
    await ask({
      ...request,
      wrote: (text) => {
        told.push(text);
      },
    });
  return { ask, bodies, hear, told };
};

const WORDS = "Maçã, não: é açaí.";
const HALF = WORDS.slice(0, WORDS.length / 2);
// MiniMax doesn't say how a call to a tool comes in parts.
const IN_PARTS = KEY_PROVIDERS.filter((p) => p !== "minimax");

describe.each(IN_PARTS)("%s, answering in parts", (provider) => {
  it("tells the text as it comes, and ends as an answer that came whole", async () => {
    const other = { args: { page: "Açaí" }, id: "call_2", name: WIKI.name };
    const cases: Said[] = [
      { text: WORDS },
      { calls: [read] },
      { calls: [read, other], text: WORDS },
      { end: "cut", text: WORDS },
      { calls: [read], end: "cut", text: WORDS },
      { end: "odd", text: WORDS },
      { end: "refused" },
      {},
    ];
    for (const said of cases) {
      const whole = await serving(provider, () => says(provider, said)).ask({
        tools: [WIKI],
      });
      const { bodies, hear, told } = await streaming(
        provider,
        partsSay(provider, said)
      );
      await expect(hear({ tools: [WIKI] })).resolves.toStrictEqual(whole);
      expect(told).toStrictEqual(said.text === undefined ? [] : [HALF, WORDS]);
      expect(bodies).toHaveLength(1);
      expect(bodies[0]?.stream).toBeTruthy();
    }
  });

  it("comes whole when no one reads it as it is written", async () => {
    const { ask, sent } = serving(provider, () =>
      says(provider, { text: WORDS })
    );
    await ask();
    expect(sent[0]?.body.stream ?? false).toBeFalsy();
  });

  it("takes a whole answer all the same", async () => {
    const told: string[] = [];
    const { ask } = serving(provider, () => says(provider, { text: WORDS }));
    await expect(
      ask({
        wrote: (text) => {
          told.push(text);
        },
      })
    ).resolves.toMatchObject({ ok: true, text: WORDS, tokens: 22 });
    expect(told).toStrictEqual([]);
  });

  it("is no answer when it stops before its end", async () => {
    const events = partsSay(provider, { text: WORDS });
    // Up to its last word: neither how it ended nor what it used.
    const last = events.findLastIndex((e) =>
      JSON.stringify(e).includes("açaí")
    );
    const { hear, told } = await streaming(
      provider,
      events.slice(0, provider === "openai" ? -1 : last + 1),
      { done: false }
    );
    await expect(hear()).resolves.toStrictEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(told).toStrictEqual([HALF, WORDS]);
  });

  it("is no answer when the provider says it failed on the way", async () => {
    const error = { code: "server_error", message: KEY, type: "server_error" };
    const events = partsSay(provider, { text: WORDS });
    const { hear } = await streaming(provider, [
      ...events.slice(0, provider === "openai" ? -1 : 4),
      { ...error, error, event_type: "error", type: "error" },
    ]);
    const outcome = await hear();
    expect(outcome).toStrictEqual({ ok: false, reason: "unavailable" });
  });

  it("reads lines that end in any of the three ways", async () => {
    for (const line of ["\r\n", "\r"]) {
      const { hear, told } = await streaming(
        provider,
        partsSay(provider, { text: WORDS }),
        { line }
      );
      await expect(hear()).resolves.toMatchObject({ ok: true, text: WORDS });
      expect(told).toStrictEqual([HALF, WORDS]);
    }
  });
});

const thought = (part: Record<string, unknown>) => ({
  choices: [{ delta: { reasoning_details: [part] }, index: 0 }],
});

// How each says it failed once a 200 is out.
const openaiFails = (code: string) => ({ code, message: KEY, type: "error" });
const anthropicFails = (type: string) => ({
  error: { message: KEY, type },
  type: "error",
});
const geminiFails = (code: string) => ({
  error: { code, message: KEY },
  event_type: "error",
});
const nestedFails = (code: string) => ({
  error: { code, message: KEY },
  type: "error",
});
const responseFails = (code: string) => ({
  response: { error: { code, message: KEY }, output: [], status: "failed" },
  type: "response.failed",
});
// The code is the status itself.
const openrouterFails = (code: string) => ({
  choices: [{ delta: { content: "" }, finish_reason: "error", index: 0 }],
  error: { code: Number(code), message: KEY },
});

describe("an answer in parts", () => {
  it("fails as it would have whole when its provider says so before it began", async () => {
    const cases: [KeyProvider, (code: string) => unknown, string, number][] = [
      ["anthropic", anthropicFails, "overloaded_error", 529],
      ["anthropic", anthropicFails, "api_error", 500],
      ["anthropic", anthropicFails, "rate_limit_error", 429],
      ["anthropic", anthropicFails, "timeout_error", 504],
      ["openai", openaiFails, "rate_limit_exceeded", 429],
      ["openai", openaiFails, "server_error", 500],
      ["openai", nestedFails, "rate_limit_exceeded", 429],
      ["openai", responseFails, "rate_limit_exceeded", 429],
      ["openai", responseFails, "server_error", 500],
      ["openrouter", openrouterFails, "429", 429],
      ["openrouter", openrouterFails, "502", 502],
      ["openrouter", openrouterFails, "503", 503],
      ["anthropic", anthropicFails, "billing_error", 402],
      ["gemini", geminiFails, "quota_exceeded", 429],
      ["gemini", geminiFails, "permission_denied", 403],
      ["gemini", geminiFails, "service_unavailable", 503],
      ["gemini", geminiFails, "too_many_requests", 429],
      ["gemini", geminiFails, "gateway_timeout", 504],
    ];
    for (const [provider, failing, code, status] of cases) {
      const whole = await serving(provider, () => ({
        json: async () => ({}),
        status,
      })).ask();
      const events = partsSay(provider, { text: WORDS });
      const early = await streaming(provider, [events[0], failing(code)]);
      await expect(early.hear()).resolves.toStrictEqual(whole);
      // Once it began, nobody knows what it used.
      const late = await streaming(provider, [
        ...events.slice(0, -2),
        failing(code),
      ]);
      await expect(late.hear()).resolves.toStrictEqual({
        ok: false,
        reason: "unavailable",
      });
    }
  });

  it("is whole at its last event, whatever becomes of the connection", async () => {
    for (const provider of ["anthropic", "gemini", "openai"] as const) {
      const url = await reaching((_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        // It never ends.
        res.write(
          partsSay(provider, { text: WORDS })
            .map((event) => `data: ${JSON.stringify(event)}\n\n`)
            .join("")
        );
      });
      const { ask } = serving(
        provider,
        async ({ body, headers }) =>
          await fetchTransport(url, {
            body: JSON.stringify(body),
            headers,
            method: "POST",
            signal: AbortSignal.timeout(20_000),
          })
      );
      await expect(ask({ wrote: () => {} })).resolves.toStrictEqual({
        cut: false,
        ok: true,
        text: WORDS,
        tokens: 22,
      });
    }
  });

  it("leaves usage unknown when only its start was counted", async () => {
    const { hear } = await streaming(
      "anthropic",
      partsSay("anthropic", { text: WORDS }).map((event) =>
        isRecord(event) && event.type === "message_delta"
          ? { delta: event.delta, type: event.type }
          : event
      )
    );
    await expect(hear()).resolves.toStrictEqual({
      cut: false,
      ok: true,
      text: WORDS,
    });
  });

  it("keeps apart calls that share a place, and arguments that come whole", async () => {
    const calls = (id: string, page: string) => ({
      choices: [
        {
          delta: {
            tool_calls: [
              { function: { arguments: { page }, name: WIKI.name }, id },
            ],
          },
        },
      ],
    });
    const { hear } = await streaming("zai", [
      calls("call_1", "Fruit"),
      calls("call_2", "Açaí"),
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    ]);
    await expect(hear({ tools: [WIKI] })).resolves.toMatchObject({
      calls: [
        { arguments: '{"page":"Fruit"}', name: WIKI.name },
        { arguments: '{"page":"Açaí"}', name: WIKI.name },
      ],
      ok: true,
    });
  });

  it("is read the same wherever its bytes are cut", async () => {
    const bytes = Buffer.from(
      ': hi\r\n\r\ndata:\r\n\r\ndata: \r\n\r\nevent: x\r\ndata: {"a":\r\ndata: "é"}\r\n\r\ndata:[1]\r\n\r\ndata: [DONE]\r\n\r\ndata: 2\r\n\r\n'
    );
    for (let size = 1; size <= bytes.length; size += 1) {
      const cut = async function* cut() {
        for (let from = 0; from < bytes.length; from += size) {
          yield bytes.subarray(from, from + size);
        }
      };
      const found: unknown[] = [];
      for await (const event of eventsOf(cut())) {
        found.push(event);
      }
      expect(found).toStrictEqual([{ a: "é" }, [1]]);
    }
  });

  it("isn't asked of MiniMax", async () => {
    const told: string[] = [];
    const { ask, sent } = serving("minimax", () =>
      says("minimax", { text: WORDS })
    );
    await expect(
      ask({
        wrote: (text) => {
          told.push(text);
        },
      })
    ).resolves.toMatchObject({ ok: true, text: WORDS });
    expect(sent[0]?.body).toMatchObject({ stream: false });
    expect(told).toStrictEqual([]);
  });

  it("is asked for with its count where the provider leaves it out", async () => {
    for (const provider of IN_PARTS) {
      const { ask, sent } = serving(provider, () =>
        says(provider, { text: WORDS })
      );
      await ask({ wrote: () => {} });
      expect(sent[0]?.body.stream_options).toStrictEqual(
        provider === "deepseek" || provider === "moonshot"
          ? { include_usage: true }
          : undefined
      );
    }
  });

  it("is asked for whole when OpenAI turns away only the parts", async () => {
    const refusing = (param: string) =>
      serving("openai", ({ body }) =>
        body.stream === true
          ? { json: async () => ({ error: { param } }), status: 400 }
          : says("openai", { text: WORDS })
      );
    const parts = refusing("stream");
    await expect(parts.ask({ wrote: () => {} })).resolves.toMatchObject({
      ok: true,
      text: WORDS,
    });
    expect(parts.sent.map(({ body }) => body.stream)).toStrictEqual([
      true,
      undefined,
    ]);
    // Stopped meanwhile, it isn't asked for again, and used nothing.
    for (const body of ["whole", "cut"]) {
      const stop = new AbortController();
      const stopped = serving("openai", () => ({
        json: async () => {
          stop.abort();
          if (body === "cut") {
            throw new Error("aborted");
          }
          return { error: { param: "stream" } };
        },
        status: 400,
      }));
      await expect(
        stopped.ask({ wrote: () => {} }, stop.signal)
      ).resolves.toStrictEqual({ ok: false, reason: "timeout", unsent: true });
      expect(stopped.sent).toHaveLength(1);
    }
    // Anything else it turns away is asked for once.
    const model = refusing("model");
    await expect(model.ask({ wrote: () => {} })).resolves.toStrictEqual({
      ok: false,
      reason: "rejected",
    });
    expect(model.sent).toHaveLength(1);
  });

  it("keeps OpenRouter's thinking as it would have come whole", async () => {
    const text = { format: "x", index: 0, type: "reasoning.text" };
    const sealed = { data: "abc", index: 1, type: "reasoning.encrypted" };
    const { hear } = await streaming("openrouter", [
      thought({ ...text, text: "One " }),
      thought({ ...text, text: "two" }),
      thought({ ...text, signature: "opaque", text: "" }),
      thought(sealed),
      thought(sealed),
      ...partsSay("openrouter", { calls: [read] }),
    ]);
    const outcome = await hear({ tools: [WIKI] });
    const items = outcome.ok ? records(outcome.continuation?.items) : [];
    expect(items[0]?.reasoning_details).toStrictEqual([
      { ...text, signature: "opaque", text: "One two" },
      sealed,
      sealed,
    ]);
  });

  it("stops at an answer, or an event, that has no end", async () => {
    const signal = AbortSignal.timeout(20_000);
    const run = async (chunk: string, limit: number) => {
      // Leave the response open just past the limit. Even if the kernel can
      // buffer it all, only a reader that stops on its own will close it.
      const state = { closed: false, sent: 0 };
      const url = await reaching((_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.on("close", () => {
          state.closed = true;
        });
        const more = (): void => {
          while (!res.destroyed && state.sent <= limit) {
            state.sent += chunk.length;
            if (!res.write(chunk)) {
              res.once("drain", more);
              return;
            }
          }
        };
        more();
      });
      const { ask } = serving(
        "anthropic",
        async ({ body, headers }) =>
          await fetchTransport(url, {
            body: JSON.stringify(body),
            headers,
            method: "POST",
            signal,
          })
      );
      await expect(ask({ wrote: () => {} }, signal)).resolves.toStrictEqual({
        ok: false,
        reason: "unavailable",
      });
      await expect.poll(() => state.closed).toBeTruthy();
      expect(signal.aborted).toBeFalsy();
    };
    const ping = `data: ${JSON.stringify({ pad: "x".repeat(60_000), type: "ping" })}\n\n`;
    await run(ping, 32 * MB);
    await run("x".repeat(60_000), 4 * MB);
  });

  it("is a timeout when it is ended on the way, and tells nothing more", async () => {
    const ending = new AbortController();
    const url = await reaching((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const [first, ...rest] = partsSay("openai", { text: WORDS });
      res.write(
        [first, rest[0]].map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")
      );
    });
    const service = serviceFor(
      { model: firstModel("openai"), provider: "openai" },
      KEY,
      async (_url, init) => await fetchTransport(url, init)
    );
    const told: string[] = [];
    await expect(
      service?.reply(
        {
          input: [{ role: "user", text: "Hello" }],
          instructions: "Be brief.",
          maxOutputTokens: 500,
          wrote: (text) => {
            told.push(text);
            ending.abort();
          },
        },
        ending.signal
      )
    ).resolves.toStrictEqual({ ok: false, reason: "timeout" });
    expect(told).toStrictEqual([HALF]);
  });
});

const down: Probe = async () => {
  throw new Error("no route");
};

const answering =
  (status: number, body: unknown): Probe =>
  async () => ({ json: async () => body, status });

const checked = async (
  provider: KeyProvider,
  probe: Probe
): Promise<KeyCheck> =>
  await checkKey(provider, KEY, AbortSignal.timeout(5000), probe);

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
      [401, "refused"],
      [403, "refused"],
      [429, "unreachable"],
      [500, "unreachable"],
    ];
    for (const provider of KEY_PROVIDERS) {
      for (const [status, found] of answers) {
        const urls: string[] = [];
        const probe: Probe = async (url, init) => {
          urls.push(url);
          expect(JSON.stringify(init.headers)).toContain(KEY);
          expect(init.body ?? "").not.toContain(KEY);
          return { json: async () => ({}), status };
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
    await expect(checked("openai", down)).resolves.toBe("unreachable");
  });

  it("is told apart from a check its provider no longer takes", async () => {
    for (const provider of KEY_PROVIDERS) {
      // Google answers a bad key with 400. For Z.ai it is a model or an API
      // that is gone (1211, 1221).
      await expect(
        checked(provider, answering(400, { error: { code: "1211" } }))
      ).resolves.toBe(provider === "gemini" ? "refused" : "outdated");
      await expect(checked(provider, answering(404, {}))).resolves.toBe(
        "outdated"
      );
    }
  });

  it("is refused by what MiniMax says inside a 200", async () => {
    const inside = async (status_code: unknown) =>
      await checked("minimax", answering(200, { base_resp: { status_code } }));
    await expect(inside(0)).resolves.toBe("ok");
    await expect(inside(1004)).resolves.toBe("refused");
    await expect(inside(2049)).resolves.toBe("refused");
    await expect(inside(1002)).resolves.toBe("unreachable");
    await expect(
      checked("minimax", answering(200, { data: [] }))
    ).resolves.toBe("ok");
    await expect(
      checked("minimax", async () => ({
        json: async () => {
          throw new Error(KEY);
        },
        status: 200,
      }))
    ).resolves.toBe("unreachable");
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
