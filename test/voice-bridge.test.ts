// What the voice service asks this server for (src/server/voice-bridge.ts), over
// real HTTP. Who may have what is decided elsewhere
// (postgres-agent-voice.test.ts); here, that nobody passes without the token,
// that nothing in another shape is used, and how an answer goes out in pieces.
import { once } from "node:events";
import { createServer, request } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentVoice } from "../src/core/postgres/agent-voice";
import { VoiceRefusalError } from "../src/core/postgres/voice-refusal";
import { answerVoice, isBridgePath } from "../src/server/voice-bridge";
import type { VoiceBridge } from "../src/server/voice-bridge";

const TOKEN = "b".repeat(40);
const ASKED = {
  agentId: "agent-1",
  callId: "call-1",
  maxTokens: 120,
  messages: [{ content: "Bom dia", role: "user" }],
  system: "You are in a call.",
};
const LINE = { endMs: 9, lang: null, speaker: "u:ana", startMs: 5, text: "Oi" };

describe("the door of the voice service", () => {
  let server: Server;
  let base = "";
  let voice: {
    ask: ReturnType<typeof vi.fn<AgentVoice["ask"]>>;
    context: ReturnType<typeof vi.fn<AgentVoice["context"]>>;
    reply: ReturnType<typeof vi.fn<AgentVoice["reply"]>>;
    said: ReturnType<typeof vi.fn<AgentVoice["said"]>>;
  };
  let failed: unknown[];

  beforeEach(async () => {
    failed = [];
    voice = {
      ask: vi.fn<AgentVoice["ask"]>().mockResolvedValue("message-1"),
      context: vi.fn<AgentVoice["context"]>(),
      reply: vi.fn<AgentVoice["reply"]>(),
      said: vi.fn<AgentVoice["said"]>().mockResolvedValue(),
    };
    const bridge: VoiceBridge = { bodyMs: 300, token: TOKEN, voice };
    server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (!isBridgePath(url.pathname)) {
        res.writeHead(418).end();
        return;
      }
      void (async () => {
        try {
          await answerVoice(bridge, req, res, url);
        } catch (error) {
          failed.push(error);
          res.writeHead(503).end();
        }
      })();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- it listens on a port, never on a pipe
    const { port } = server.address() as AddressInfo;
    base = `http://127.0.0.1:${port}/voice-bridge`;
  });

  afterEach(() => {
    server.closeAllConnections();
    server.close();
  });

  const post = async (
    path: string,
    body: unknown,
    token = TOKEN
  ): Promise<Response> =>
    await fetch(`${base}${path}`, {
      body: typeof body === "string" ? body : JSON.stringify(body),
      headers: { authorization: `Bearer ${token}` },
      method: "POST",
    });

  it("opens only with its token", async () => {
    const answers = await Promise.all([
      post("/events", { events: [] }, ""),
      post("/events", { events: [] }, `${TOKEN}b`),
      fetch(`${base}/calls/call-1/context?agentId=agent-1`),
    ]);
    expect(answers.map((r) => r.status)).toStrictEqual([401, 401, 401]);
    expect(voice.said).not.toHaveBeenCalled();
    expect(voice.context).not.toHaveBeenCalled();
  });

  it("has nothing at any other path or method", async () => {
    const answers = await Promise.all([
      post("/chat", {}),
      post("/calls/call-1/context", {}),
      fetch(`${base}/reply`, { headers: { authorization: `Bearer ${TOKEN}` } }),
    ]);
    expect(answers.map((r) => r.status)).toStrictEqual([404, 404, 404]);
  });

  it.each([
    ["/events", "not json"],
    ["/events", []],
    ["/events", { events: {} }],
    ["/events", { events: Array.from({ length: 201 }, () => ({})) }],
    [
      "/events",
      {
        events: [
          {
            callId: "call-1",
            items: [{ ...LINE, startMs: -1 }],
            type: "utterances",
          },
        ],
      },
    ],
    // However they are split between events.
    [
      "/events",
      {
        events: Array.from({ length: 3 }, (_, i) => ({
          callId: `call-${i}`,
          items: Array.from({ length: 67 }, () => LINE),
          type: "utterances",
        })),
      },
    ],
    [
      "/events",
      {
        events: [
          {
            callId: "call-1",
            items: [LINE, { ...LINE, text: "O\0i" }],
            type: "utterances",
          },
        ],
      },
    ],
    ["/events", { events: [], more: "x".repeat(1_000_001) }],
    ["/reply", { ...ASKED, messages: [] }],
    ["/reply", { ...ASKED, messages: [{ content: "x", role: "system" }] }],
    ["/reply", { ...ASKED, maxTokens: 301 }],
    ["/reply", { ...ASKED, callId: 7 }],
    ["/handoff", { agentId: "agent-1", callId: "call-1", speaker: "u:ana" }],
  ])("refuses %s in another shape", async (path, body) => {
    const answer = await post(path, body);
    expect(answer.status).toBe(400);
    await expect(answer.json()).resolves.toStrictEqual({
      error: { code: "invalid_request" },
    });
    for (const used of Object.values(voice)) {
      expect(used).not.toHaveBeenCalled();
    }
  });

  it("takes the words of the events, by call, and leaves the rest", async () => {
    const answer = await post("/events", {
      events: [
        {
          callId: "call-1",
          identity: "u:ana",
          joined: true,
          type: "participant",
        },
        { callId: "call-1", items: [LINE], type: "utterances" },
        { callId: "call-2", items: [LINE], type: "utterances" },
        { anything: true, type: "of tomorrow" },
      ],
    });
    await expect(answer.json()).resolves.toStrictEqual({ ok: true });
    const line = { speaker: "u:ana", startMs: 5, text: "Oi" };
    expect(voice.said.mock.calls).toStrictEqual([
      ["call-1", [line]],
      ["call-2", [line]],
    ]);
  });

  it("sends an answer in pieces, as it is written", async () => {
    voice.reply.mockImplementation(async (_p, _signal, wrote) => {
      wrote("Bom");
      wrote("Bom dia");
      await Promise.resolve();
      return { cut: false, ok: true, text: "Bom dia, Ana." };
    });
    const answer = await post("/reply", { ...ASKED, notes: "Be short." });
    expect(answer.headers.get("content-type")).toBe("application/x-ndjson");
    await expect(answer.text()).resolves.toBe(
      '{"delta":"Bom"}\n{"delta":" dia"}\n{"delta":", Ana."}\n{"done":true}\n'
    );
    expect(voice.reply.mock.calls[0]?.[0]).toStrictEqual({
      agentId: "agent-1",
      callId: "call-1",
      input: [{ role: "user", text: "Bom dia" }],
      instructions: "You are in a call.\n\nBe short.",
      maxOutputTokens: 120,
    });
  });

  it("says that an answer failed: before a word, half way, or started over", async () => {
    const failure = { ok: false, reason: "unavailable" } as const;
    voice.reply.mockResolvedValueOnce(failure);
    const before = await post("/reply", ASKED);
    expect(before.status).toBe(503);
    await expect(before.json()).resolves.toStrictEqual({
      error: { code: "provider_error" },
    });
    voice.reply.mockImplementationOnce(async (_p, _signal, wrote) => {
      wrote("Bom");
      await Promise.resolve();
      return failure;
    });
    const half = await post("/reply", ASKED);
    await expect(half.text()).resolves.toBe(
      '{"delta":"Bom"}\n{"error":"reply_failed"}\n'
    );
    voice.reply.mockImplementationOnce(async (_p, _signal, wrote) => {
      wrote("Bom");
      await Promise.resolve();
      return { cut: false, ok: true, text: "Boa tarde" };
    });
    const over = await post("/reply", ASKED);
    await expect(over.text()).resolves.toBe(
      '{"delta":"Bom"}\n{"error":"reply_failed"}\n'
    );
  });

  it("stops the model when the service hangs up", async () => {
    const stopped = vi.fn<() => void>();
    voice.reply.mockImplementation(async (_p, signal, wrote) => {
      wrote("Bom");
      await once(signal, "abort");
      stopped();
      return { ok: false, reason: "timeout" };
    });
    const asking = new AbortController();
    const answer = await fetch(`${base}/reply`, {
      body: JSON.stringify(ASKED),
      headers: { authorization: `Bearer ${TOKEN}` },
      method: "POST",
      signal: asking.signal,
    });
    expect(answer.status).toBe(200);
    asking.abort();
    await vi.waitFor(() => {
      expect(stopped).toHaveBeenCalledOnce();
    });
  });

  it.each([
    ["call.ended", 409],
    ["call.agent_not_in", 403],
    ["call.speaker", 403],
    ["call.not_started", 409],
  ] as const)("passes on the refusal %s", async (code, status) => {
    voice.ask.mockRejectedValue(new VoiceRefusalError(code));
    const { agentId, callId } = ASKED;
    const answer = await post("/handoff", {
      agentId,
      callId,
      speaker: "u:ana",
      task: "the service's own words",
      text: "Cria o canal",
    });
    expect(answer.status).toBe(status);
    await expect(answer.json()).resolves.toStrictEqual({ error: { code } });
  });

  it("leaves any other failure to the server, without its words", async () => {
    voice.said.mockRejectedValue(new Error("connect 10.0.0.2"));
    const answer = await post("/events", {
      events: [{ callId: "call-1", items: [LINE], type: "utterances" }],
    });
    expect(answer.status).toBe(503);
    await expect(answer.text()).resolves.toBe("");
    expect(failed).toHaveLength(1);
  });

  it("does not wait for a body that never comes", async () => {
    const asking = request(`${base}/events`, {
      headers: { authorization: `Bearer ${TOKEN}`, "content-length": "50" },
      method: "POST",
    });
    asking.write("{");
    await expect(once(asking, "error")).resolves.toHaveLength(1);
    expect(voice.said).not.toHaveBeenCalled();
  });
});
