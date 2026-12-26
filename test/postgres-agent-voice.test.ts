// An agent in a voice call (docs/adr/0019-voz-dos-agentes.md): this server whole,
// with a signed-in page, a stand-in for the voice service on one side and for
// its worker on the other. What was said becomes the conversation, work asked
// for by voice is an ordinary reply with its approvals, and whoever loses the
// agent loses the call. Real PostgreSQL in Docker: only with POSTGRES_PROOF=1.
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import type {
  AgentService,
  ReplyOutcome,
  ReplyRequest,
} from "../src/core/ai/service";
import { limited } from "../src/core/postgres/ai-limit";
import { aiServices } from "../src/core/postgres/ai-services";
import { deviceIdFromHash } from "../src/core/postgres/devices";
import { startCalls } from "../src/server/calls";
import type { Calls } from "../src/server/calls";
import { serveChannels } from "../src/server/postgres-channels";
import { PostgresChatPages } from "../src/server/postgres-chat";
import { answerVoice, isBridgePath } from "../src/server/voice-bridge";
import { failureNote } from "../src/shared/agents";
import type { EnteredCall } from "../src/shared/calls";
import { L, setLang } from "../src/shared/lang";
import type { Result } from "../src/shared/rpc";
import type { Agent, Message, Person } from "../src/shared/types";
import { FakeVoiceService, VOICE_TOKEN } from "./helpers/fake-voice-service";
import { openPage, waitFor } from "./helpers/postgres-page";
import type { Page } from "./helpers/postgres-page";
import {
  cleanProof,
  connection,
  defaultRevocations,
  discardRevocations,
  FIXTURE,
  loadProof,
  prepareProof,
  revocationsOf,
  startInstallation,
} from "./helpers/postgres-proof";
import type { ProofInstallation } from "./helpers/postgres-proof";

const BRIDGE = "b".repeat(40);
// Long enough for a call to the database to be none of it.
const LISTENING = { firstWordMs: 1000, silenceMs: 3000 };
const SOME_TEXT: unknown = expect.any(String);
const owner: Person = {
  about: "",
  id: FIXTURE.owner,
  name: "Ana",
  role: "owner",
};

const member: Person = {
  about: "",
  id: FIXTURE.member,
  name: "Bia",
  role: "member",
};
const LAPTOP = "bia-laptop";

const listen = async (server: Server): Promise<string> => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- it listens on a port, never on a pipe
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
};

const toolsOf = (request?: ReplyRequest): string[] =>
  (request?.tools ?? []).map((tool) => tool.name);

// Work has tools, and a spoken answer none.
const isSpoken = (request: ReplyRequest): boolean =>
  request.tools === undefined;

const question = (which: string): ReplyOutcome => ({
  calls: [
    {
      arguments: JSON.stringify({ choices: [], question: which }),
      name: "ask_question",
    },
  ],
  cut: false,
  ok: true,
  text: "",
});

// What the person hears in place of an answer that never started.
const note = (reason: Parameters<typeof failureNote>[0]): string =>
  `${JSON.stringify({ delta: failureNote(reason) })}\n{"done":true}\n`;

const stalls: AgentService["reply"] = async (_request, signal) => {
  await once(signal, "abort");
  return { ok: false, reason: "unavailable" };
};

const refusal = async (answer: Response): Promise<unknown> => [
  answer.status,
  await answer.json(),
];

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "an agent in a call on PostgreSQL",
  () => {
    let alpha: ProofInstallation;
    let root = "";
    let sql: Pool;
    let pool: Pool;
    let voice: FakeVoiceService;
    let pages: PostgresChatPages;
    let calls: Calls;
    let http: Server;
    let base = "";
    let page: Page;
    let agent: Agent;
    let dm = "";
    let serial = 0;
    // What the model was asked, and what it says.
    let asked: ReplyRequest[];
    let model: AgentService["reply"];
    let spent: { personId: string; purpose: string }[];

    // Whether no AI service is set up.
    let noService = false;

    const serve = async (bridge: string | undefined): Promise<void> => {
      const service: AgentService = {
        model: "test-model",
        reply: async (request, signal) => {
          asked.push(request);
          return await model(request, signal);
        },
      };
      pages = new PostgresChatPages(pool, revocationsOf(alpha), {
        agents: { limits: { timeoutMs: 5000 }, service },
        installation: { name: "Pomar" },
        log: () => {},
      });
      calls = startCalls(pages, pool, {
        config: {
          livekit: new URL("http://127.0.0.1:9"),
          service: new URL(await listen(voice.server)),
          token: VOICE_TOKEN,
          ...(bridge === undefined ? {} : { bridge }),
        },
        installation: { id: "installation-1", name: "Pomar" },
        listening: LISTENING,
        services: {
          ...aiServices(noService ? undefined : limited(service, pool)),
          spent: async ({ personId, purpose }) => {
            spent.push({ personId, purpose });
            await Promise.resolve();
          },
        },
        // Nobody connects to a room here.
        who: vi.fn<Parameters<typeof startCalls>[2]["who"]>(),
      });
      serveChannels(pages, pool);
      await pages.start();
      http = createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (calls.bridge !== undefined && isBridgePath(url.pathname)) {
          void answerVoice(calls.bridge, req, res, url);
        } else if (
          req.headers["x-person"] === owner.id &&
          pages.handles(url.pathname)
        ) {
          pages.handle(req, res, url, owner);
        } else if (
          req.headers["x-person"] === member.id &&
          pages.handles(url.pathname)
        ) {
          pages.handle(req, res, url, member, deviceIdFromHash(LAPTOP));
        } else {
          res.writeHead(401).end();
        }
      });
      base = await listen(http);
      page = await openPage(base, { "x-person": owner.id });
    };

    const stop = async (): Promise<void> => {
      page.close();
      await pages.stop();
      await calls.stop();
      for (const one of [http, voice.server]) {
        one.closeAllConnections();
        one.close();
      }
    };

    const ask = async (
      what: string,
      body?: Record<string, unknown>
    ): Promise<Response> =>
      await fetch(`${base}/voice-bridge${what}`, {
        headers: { authorization: `Bearer ${BRIDGE}` },
        ...(body === undefined
          ? {}
          : { body: JSON.stringify(body), method: "POST" }),
      });

    const start = async (): Promise<EnteredCall> =>
      await page.call<EnteredCall>("startCall", { conversationId: dm });
    const hear = async (
      callId: string,
      ...items: { speaker: string; startMs: number; text: string }[]
    ): Promise<void> => {
      const answer = await ask("/events", {
        events: [
          {
            callId,
            items: items.map((item) => ({
              ...item,
              endMs: item.startMs + 1,
              lang: null,
            })),
            type: "utterances",
          },
        ],
      });
      expect(answer.status).toBe(200);
    };
    const handoff = async (
      callId: string,
      text: string,
      who = owner
    ): Promise<Response> =>
      await ask("/handoff", {
        agentId: agent.id,
        callId,
        speaker: `u:${who.id}`,
        task: "words of the service",
        text,
      });
    const reply = async (callId: string, agentId = agent.id) =>
      await ask("/reply", {
        agentId,
        callId,
        maxTokens: 120,
        messages: [{ content: "Bom dia", role: "user" }],
        system: "You are Clara, in a call.",
      });
    const written = async (): Promise<string[]> => {
      const { rows } = await sql.query<{ line: string }>(
        "SELECT author_kind || ': ' || text AS line FROM messages WHERE conversation_id = $1 ORDER BY seq",
        [dm]
      );
      return rows.map((r) => r.line);
    };
    const heard = (): Message[] =>
      page
        .events()
        .flatMap((e) =>
          e.type === "message" && e.message.conversationId === dm
            ? [e.message]
            : []
        );
    const callGone = async (): Promise<void> => {
      await waitFor("the call to be over", async () => {
        const { rowCount } = await sql.query("SELECT 1 FROM calls");
        return rowCount === 0 && voice.rooms.size === 0;
      });
    };

    beforeAll(async () => {
      setLang("en");
      root = path.join(mkdtempSync(path.join(tmpdir(), "pg-voice-")), "proof");
      mkdirSync(root);
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("An installation is needed");
      }
      alpha = first;
      sql = new Pool(connection(alpha, "admin"));
      sql.on("error", () => {});
      pool = await startInstallation(alpha);
    }, 300_000);

    beforeEach(async () => {
      voice = new FakeVoiceService();
      asked = [];
      spent = [];
      model = async () =>
        await Promise.resolve({ cut: false, ok: true, text: "Bom dia, Ana." });
      await serve(BRIDGE);
      serial += 1;
      agent = await page.call<Agent>("createAgent", {
        handle: `clara-${serial}`,
        instructions: "Answer in Portuguese.",
        name: `Clara ${serial}`,
        role: "Finance",
      });
      dm = await page.call<string>("openDm", { agentId: agent.id });
    }, 60_000);

    afterEach(async () => {
      noService = false;
      await stop();
      await sql.query("DELETE FROM ai_limit");
      await sql.query("DELETE FROM calls");
      await sql.query("DELETE FROM agent_pause");
    }, 60_000);

    afterAll(async () => {
      await Promise.all([pool.end(), sql.end()]);
      if (existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      discardRevocations(defaultRevocations(root));
    }, 120_000);

    it("brings the agent into the room before anyone hears of the call", async () => {
      const call = await start();
      expect(call.people.map((p) => p.id)).toStrictEqual([owner.id]);
      expect([...(voice.agents.get(call.id) ?? [])]).toStrictEqual([agent.id]);
      const brought = voice.asked.find((a) => a.path.endsWith("/agents"));
      expect(brought?.body).toMatchObject({
        agentId: agent.id,
        locale: "en",
        name: agent.name,
        role: "Finance",
        voiceHint: "feminine",
      });
    });

    it("has no call with an agent where agents have no voice", async () => {
      await stop();
      voice = new FakeVoiceService();
      await serve(undefined);
      await expect(start()).rejects.toThrow(L("core.calls.notHere"));
      const answer = await ask("/events", { events: [] });
      expect(answer.status).toBe(401);
      expect(voice.asked).toStrictEqual([]);
    });

    it("opens no call when the agent can't be brought", async () => {
      voice.agentless = true;
      await expect(start()).rejects.toThrow(L("core.calls.couldntStart"));
      await callGone();
    });

    it("tells the service who is there and what was written, and nothing else", async () => {
      await page.call("sendMessage", { conversationId: dm, text: "O prazo?" });
      await pages.replies.idle();
      const call = await start();
      await hear(call.id, {
        speaker: `u:${owner.id}`,
        startMs: 5,
        text: "Oi, Clara.",
      });
      const answer = await ask(`/calls/${call.id}/context?agentId=${agent.id}`);
      expect(answer.status).toBe(200);
      await expect(answer.json()).resolves.toStrictEqual({
        agent: {
          computer: false,
          name: agent.name,
          persona: "Answer in Portuguese.",
          role: "Finance",
        },
        call: {
          channelId: dm,
          kind: "dm",
          orgId: "installation-1",
          recording: false,
          title: agent.name,
        },
        cameraRooms: [],
        names: [agent.name, SOME_TEXT],
        org: { context: "", name: "Pomar" },
        recentChat: [
          {
            at: SOME_TEXT,
            identity: `u:${owner.id}`,
            text: "O prazo?",
          },
          {
            at: SOME_TEXT,
            identity: `a:${agent.id}`,
            text: "Bom dia, Ana.",
          },
        ],
        roster: [
          {
            identity: `u:${owner.id}`,
            kind: "person",
            name: SOME_TEXT,
          },
          { identity: `a:${agent.id}`, kind: "agent", name: agent.name },
        ],
      });
    });

    it("keeps each line once, as a message that is nobody's news", async () => {
      const call = await start();
      const lines = [
        { speaker: `u:${owner.id}`, startMs: 100, text: " Oi, Clara. " },
        { speaker: `a:${agent.id}`, startMs: 900, text: "Oi, Ana." },
        { speaker: "u:someone-else", startMs: 950, text: "Not here" },
        { speaker: `a:another`, startMs: 960, text: "Not here" },
        { speaker: `u:${owner.id}`, startMs: 970, text: "  " },
      ];
      await hear(call.id, ...lines);
      await hear(call.id, ...lines);
      await hear("no-such-call", ...lines);
      await expect(written()).resolves.toStrictEqual([
        "person: Oi, Clara.",
        "agent: Oi, Ana.",
      ]);
      await waitFor("both lines on the page", () => heard().length === 2);
      expect(heard().map((m) => m.spoken)).toStrictEqual([true, true]);
      // Also for a page that opens later.
      const { messages } = await page.call<Result<"snapshot">>("snapshot");
      expect(
        messages
          .filter((m) => m.conversationId === dm)
          .map(({ spoken, text }) => ({ spoken, text }))
      ).toStrictEqual([
        { spoken: true, text: "Oi, Clara." },
        { spoken: true, text: "Oi, Ana." },
      ]);
      const { rows } = await sql.query(
        "SELECT 1 FROM unread u JOIN messages m ON m.id = u.message_id WHERE m.conversation_id = $1",
        [dm]
      );
      expect(rows).toStrictEqual([]);
      // Nobody was asked for work.
      expect(asked).toStrictEqual([]);
    });

    it("answers by voice with the agent's model, without tools, and counts it", async () => {
      const call = await start();
      model = async ({ wrote }) => {
        wrote?.("Bom dia");
        return await Promise.resolve({
          cut: false,
          ok: true,
          text: "Bom dia, Ana.",
          tokens: 42,
        });
      };
      const answer = await reply(call.id);
      await expect(answer.text()).resolves.toBe(
        '{"delta":"Bom dia"}\n{"delta":", Ana."}\n{"done":true}\n'
      );
      expect(asked).toHaveLength(1);
      expect(asked[0]?.tools).toBeUndefined();
      expect(asked[0]?.instructions).toBe("You are Clara, in a call.");
      expect(spent).toStrictEqual([
        { personId: owner.id, purpose: "call-reply" },
      ]);
      await expect(written()).resolves.toStrictEqual([]);
    });

    it("never says the person's name as a label, however it comes", async () => {
      const { rows } = await sql.query<{ name: string }>(
        "SELECT name FROM people WHERE id = $1",
        [owner.id]
      );
      const name = rows[0]?.name ?? "";
      const call = await start();
      model = async ({ wrote }) => {
        wrote?.(name.slice(0, 2));
        wrote?.(`${name}: Dá`);
        return await Promise.resolve({
          cut: false,
          ok: true,
          text: `${name}: Dá 42.`,
        });
      };
      const answer = await reply(call.id);
      await expect(answer.text()).resolves.toBe(
        '{"delta":"Dá"}\n{"delta":" 42."}\n{"done":true}\n'
      );
      model = async () =>
        await Promise.resolve({ cut: false, ok: true, text: name });
      const only = await reply(call.id);
      await expect(only.text()).resolves.toBe(
        `${JSON.stringify({ delta: name })}\n{"done":true}\n`
      );
    });

    it("shows the agent what they said without their name before it", async () => {
      const { rows } = await sql.query<{ name: string }>(
        "SELECT name FROM people WHERE id = $1",
        [owner.id]
      );
      const name = rows[0]?.name ?? "";
      const call = await start();
      const answer = await ask("/reply", {
        agentId: agent.id,
        callId: call.id,
        maxTokens: 120,
        messages: [
          {
            content: `${name}: Oi\n${name}: Escreve "${name}: oi"`,
            role: "user",
          },
          { content: `${name}: disse oi.`, role: "assistant" },
          { content: `${name}: Certo`, role: "user" },
        ],
        system: "You are Clara, in a call.",
      });
      await answer.text();
      expect(name).not.toBe("");
      expect(asked[0]?.input.map(({ text }) => text)).toStrictEqual([
        `Oi\nEscreve "${name}: oi"`,
        `${name}: disse oi.`,
        "Certo",
      ]);
    });

    it("asks once more a model that doesn't start", async () => {
      const call = await start();
      model = async (request, signal) =>
        asked.length === 1
          ? await stalls(request, signal)
          : { cut: false, ok: true, text: "Bom dia." };
      const slow = await reply(call.id);
      await expect(slow.text()).resolves.toBe(
        '{"delta":"Bom dia."}\n{"done":true}\n'
      );
      expect(asked).toHaveLength(2);
    });

    it.each([
      ["in the middle of", (name: string) => name.slice(0, 3)],
      ["right after", (name: string) => `${name}:`],
    ])(
      "asks once more a model that stops %s the person's name",
      async (_where, stopped) => {
        const { rows } = await sql.query<{ name: string }>(
          "SELECT name FROM people WHERE id = $1",
          [owner.id]
        );
        const call = await start();
        model = async (request, signal) => {
          if (asked.length > 1) {
            return { cut: false, ok: true, text: "Bom dia." };
          }
          request.wrote?.(stopped(rows[0]?.name ?? ""));
          return await stalls(request, signal);
        };
        const answer = await reply(call.id);
        await expect(answer.text()).resolves.toBe(
          '{"delta":"Bom dia."}\n{"done":true}\n'
        );
        expect(asked).toHaveLength(2);
      }
    );

    it("says once why no answer came", async () => {
      const call = await start();
      model = stalls;
      const none = await reply(call.id);
      await expect(none.text()).resolves.toBe(note("timeout"));
      expect(asked).toHaveLength(2);
      model = async () =>
        await Promise.resolve({ ok: false, reason: "network" });
      const failed = await reply(call.id);
      await expect(failed.text()).resolves.toBe(note("network"));
      expect(asked).toHaveLength(3);
    });

    it("says why the agent can't answer at all, and asks nothing", async () => {
      const call = await start();
      await sql.query("INSERT INTO ai_limit (tokens) VALUES (1)");
      const spentAll = await reply(call.id);
      await expect(spentAll.text()).resolves.toBe(note("spending-limit"));
      await sql.query("DELETE FROM ai_limit");
      await stop();
      voice = new FakeVoiceService();
      noService = true;
      await serve(BRIDGE);
      const again = await start();
      const nobody = await reply(again.id);
      await expect(nobody.text()).resolves.toBe(note("not-configured"));
      expect(asked).toHaveLength(0);
    });

    it("asks once a model that waits for its turn, and says its answer", async () => {
      const call = await start();
      model = async ({ waits }) => {
        waits?.(true);
        await delay(2 * LISTENING.firstWordMs);
        waits?.(false);
        return { cut: false, ok: true, text: "Bom dia." };
      };
      const late = await reply(call.id);
      await expect(late.text()).resolves.toBe(
        '{"delta":"Bom dia."}\n{"done":true}\n'
      );
      expect(asked).toHaveLength(1);
    });

    it("says nothing of an answer the person spoke over before it started", async () => {
      const call = await start();
      model = stalls;
      const over = reply(call.id);
      await waitFor("the second try", () => asked.length === 2);
      model = async () =>
        await Promise.resolve({ cut: false, ok: true, text: "Diga." });
      const next = await reply(call.id);
      await expect(next.text()).resolves.toContain("Diga.");
      const silent = await over;
      await expect(refusal(silent)).resolves.toStrictEqual([
        503,
        { error: { code: "provider_error" } },
      ]);
      expect(asked).toHaveLength(3);
    });

    it("leaves an answer that broke where it broke", async () => {
      const call = await start();
      model = async ({ wrote }) => {
        wrote?.("Bom");
        return await Promise.resolve({ ok: false, reason: "network" });
      };
      const broken = await reply(call.id);
      await expect(broken.text()).resolves.toBe(
        '{"delta":"Bom"}\n{"error":"reply_failed"}\n'
      );
      expect(asked).toHaveLength(1);
    });

    it("stops an answer once another is asked for, and once the call is over", async () => {
      const call = await start();
      const over: string[] = [];
      model = async ({ wrote }, signal) => {
        const which = `answer ${asked.length}`;
        wrote?.(which);
        await once(signal, "abort");
        over.push(which);
        return { ok: false, reason: "timeout" };
      };
      const first = await reply(call.id);
      const second = await reply(call.id);
      await waitFor("the first to stop", () => over.length === 1);
      await page.call("leaveCall", { callId: call.id, entry: call.entry });
      await waitFor("the second to stop", () => over.length === 2);
      expect(over).toStrictEqual(["answer 1", "answer 2"]);
      await expect(first.text()).resolves.toContain("reply_failed");
      await expect(second.text()).resolves.toContain("reply_failed");
      await callGone();
    });

    it("turns work into an ordinary reply, once, and says how it ended", async () => {
      const call = await start();
      const both = new AbortController();
      model = async () => {
        await once(both.signal, "abort");
        return {
          cut: false,
          ok: true,
          text: "## Pronto\n\nO **prazo** é sexta.\n\n| a | b |\n| - | - |",
        };
      };
      const text = "Qual é o prazo do contrato?";
      await hear(call.id, { speaker: `u:${owner.id}`, startMs: 10, text });
      const first = await handoff(call.id, text);
      const again = await handoff(call.id, text);
      await waitFor("the model to be asked", () => asked.length > 0);
      both.abort();
      const words = await first.text();
      expect(words).toMatch(/^\{"messageId":"[\w-]+"\}$/u);
      await expect(again.text()).resolves.toBe(words);
      await waitFor("it to be said", () => voice.said.length > 0);
      expect(voice.said).toStrictEqual([
        {
          agentId: agent.id,
          callId: call.id,
          text: "Pronto. O prazo é sexta.",
        },
      ]);
      expect(asked).toHaveLength(1);
      // What the agent says of it is in the conversation already, also when the
      // person speaks over it.
      await hear(
        call.id,
        { speaker: `a:${agent.id}`, startMs: 45, text: "Pronto." },
        { speaker: `a:${agent.id}`, startMs: 50, text: "Pronto. O prazo é" },
        { speaker: `a:${agent.id}`, startMs: 90, text: "Mais alguma coisa?" }
      );
      // Told of twice, it is still that one. Said again, it is something new.
      await hear(
        call.id,
        { speaker: `a:${agent.id}`, startMs: 50, text: "Pronto. O prazo é" },
        { speaker: `a:${agent.id}`, startMs: 200, text: "Pronto." }
      );
      const all = await written();
      expect(all).toHaveLength(5);
      expect(all[0]).toBe(`person: ${text}`);
      expect(all[1]).toContain("## Pronto");
      expect(all.slice(2)).toStrictEqual([
        "agent: Pronto.",
        "agent: Mais alguma coisa?",
        "agent: Pronto.",
      ]);
    });

    it("takes work whose line never came, and refuses it from anyone else", async () => {
      const call = await start();
      const taken = await handoff(call.id, "Resume a semana");
      expect(taken.status).toBe(200);
      const other = await ask("/handoff", {
        agentId: agent.id,
        callId: call.id,
        speaker: `u:${FIXTURE.member}`,
        text: "Resume a semana",
      });
      await expect(refusal(other)).resolves.toStrictEqual([
        403,
        { error: { code: "call.speaker" } },
      ]);
      const lines = await written();
      const mine = lines.filter((line) => line.startsWith("person"));
      expect(mine).toStrictEqual(["person: Resume a semana"]);
      // The line comes late: the same one. Later still, they asked again.
      const line = { speaker: `u:${owner.id}`, text: "Resume a semana" };
      await hear(call.id, { ...line, startMs: 700 });
      await hear(call.id, { ...line, startMs: 700 });
      await hear(call.id, { ...line, startMs: 9000 });
      const after = await written();
      expect(after.filter((one) => one.startsWith("person"))).toStrictEqual([
        "person: Resume a semana",
        "person: Resume a semana",
      ]);
    });

    it("does the work again when it is asked for again", async () => {
      const call = await start();
      const first = await handoff(call.id, "Resume a semana");
      await waitFor("the first to be said", () => voice.said.length === 1);
      const second = await handoff(call.id, "Resume a semana");
      expect(second.status).toBe(200);
      const before = await first.text();
      await expect(second.text()).resolves.not.toBe(before);
      await waitFor("the second to be said", () => voice.said.length === 2);
      // Both lines come late, and no other is written.
      const line = { speaker: `u:${owner.id}`, text: "Resume a semana" };
      await hear(
        call.id,
        { ...line, startMs: 700 },
        { ...line, startMs: 9000 }
      );
      const lines = await written();
      const mine = lines.filter((one) => one.startsWith("person"));
      expect(mine).toHaveLength(2);
    });

    it("asks with the words just said, not with the same ones said long before", async () => {
      const call = await start();
      const line = { speaker: `u:${owner.id}`, text: "Resume a semana" };
      const mine = async (): Promise<(number | null)[]> => {
        const { rows } = await sql.query<{ asks: number; start_ms: number }>(
          `SELECT s.start_ms, (SELECT count(*)::int FROM agent_replies r WHERE r.request_id = m.id) AS asks
             FROM messages m JOIN spoken_lines s ON s.message_id = m.id
            WHERE m.conversation_id = $1 AND NOT s.by_agent ORDER BY m.seq`,
          [dm]
        );
        return rows.map((r) => (r.asks === 0 ? null : r.start_ms));
      };
      await hear(call.id, { ...line, startMs: 100 });
      await sql.query("UPDATE messages SET at = at - 120000 WHERE text = $1", [
        line.text,
      ]);
      await handoff(call.id, line.text);
      await hear(call.id, { ...line, startMs: 700 });
      await expect(mine()).resolves.toStrictEqual([null, 700]);
      await waitFor("the first to be said", () => voice.said.length === 1);
      // Asked again: neither the one that is done, nor the remark before it.
      await handoff(call.id, line.text);
      await hear(call.id, { ...line, startMs: 9000 });
      await expect(mine()).resolves.toStrictEqual([null, 700, 9000]);
    });

    it("opens no address that was only said", async () => {
      await page.call("updateAgent", { id: agent.id, web: true });
      const text = "Abre https://example.com/x";
      await page.call("sendMessage", { conversationId: dm, text });
      await waitFor("the typed one to be asked", () => asked.length === 1);
      expect(toolsOf(asked[0])).toContain("web_read");
      const call = await start();
      await handoff(call.id, text);
      await waitFor("the spoken one to be asked", () => asked.length === 2);
      expect(toolsOf(asked[1])).not.toContain("web_read");
    });

    it("lets the newest work asked for keep its question", async () => {
      const call = await start();
      const go = new AbortController();
      model = async (request) => {
        const which =
          request.input.at(-1)?.text === "Qual mês?" ? "new" : "old";
        if (which === "old") {
          await once(go.signal, "abort");
        }
        return question(which);
      };
      await handoff(call.id, "Faz o resumo");
      await waitFor("the old one to be asked", () => asked.length === 1);
      await handoff(call.id, "Qual mês?");
      // Said later, and asks for nothing.
      await hear(call.id, {
        speaker: `u:${owner.id}`,
        startMs: 9000,
        text: "Hum, certo.",
      });
      go.abort();
      await waitFor("both to be said", () => voice.said.length === 2);
      const { rows } = await sql.query<{ question: string; status: string }>(
        "SELECT question, status FROM agent_questions WHERE conversation_id = $1 ORDER BY question",
        [dm]
      );
      expect(rows).toStrictEqual([
        { question: "new", status: "open" },
        { question: "old", status: "replaced" },
      ]);
    });

    it("leaves an approval to the card in the chat, whatever is said", async () => {
      const call = await start();
      model = async (request) =>
        await Promise.resolve(
          request.tools === undefined
            ? { cut: false, ok: true, text: "Combinado." }
            : {
                calls: [
                  {
                    arguments: '{"name":"Obra"}',
                    id: "c1",
                    name: "create_channel",
                  },
                ],
                cut: false,
                ok: true,
                text: "",
              }
        );
      await handoff(call.id, "Cria um canal chamado Obra");
      await waitFor("it to be said", () => voice.said.length > 0);
      expect(voice.said[0]?.text).toBe(L("core.calls.askWaits"));
      await hear(call.id, {
        speaker: `u:${owner.id}`,
        startMs: 700,
        text: "Eu aprovo.",
      });
      const { rows } = await sql.query<{ status: string }>(
        "SELECT status FROM tool_approvals WHERE conversation_id = $1",
        [dm]
      );
      expect(rows).toStrictEqual([{ status: "pending" }]);
      const answer = await reply(call.id);
      await answer.text();
      expect(asked.at(-1)?.instructions).toMatch(
        /^You are Clara, in a call\.\n\n.*Only the buttons on that card decide it/u
      );
    });

    it("says that work failed", async () => {
      const call = await start();
      model = async () =>
        await Promise.resolve({ ok: false, reason: "rejected" });
      await handoff(call.id, "Resume a semana");
      await waitFor("it to be said", () => voice.said.length > 0);
      expect(voice.said[0]?.text).toBe(L("core.calls.askFailed"));
    });

    it.each([
      [
        "the agents are paused",
        async () => await page.call("pauseAgents", { paused: true }),
      ],
      [
        "the agent is archived",
        async () =>
          await page.call("archiveAgent", { archived: true, id: agent.id }),
      ],
    ])(
      "ends the call once %s, and the service gets nothing more",
      async (_why, change) => {
        const call = await start();
        await change();
        const answers = await Promise.all([
          ask(`/calls/${call.id}/context?agentId=${agent.id}`),
          reply(call.id),
          handoff(call.id, "Resume a semana"),
        ]);
        expect(answers.map((a) => a.status)).toStrictEqual([409, 409, 409]);
        expect(asked).toStrictEqual([]);
        await callGone();
        await expect(start()).rejects.toThrow(L("core.calls.agentAway"));
      }
    );

    // The database says so before anyone was told, so the call is open still:
    // each request finds it out by itself.
    describe("someone who loses the agent in the middle of the call", () => {
      let hers: Page;
      let call: EnteredCall;
      let held: string[] = [];

      beforeEach(async () => {
        const { rows } = await sql.query<{ permissions: string[] }>(
          "SELECT permissions FROM member_permissions"
        );
        held = rows[0]?.permissions ?? [];
        await sql.query(
          "INSERT INTO person_keys (hash, person_id, created_at) VALUES ($1, $2, 1) ON CONFLICT DO NOTHING",
          [LAPTOP, member.id]
        );
        hers = await openPage(base, { "x-person": member.id });
        const id = await hers.call<string>("openDm", { agentId: agent.id });
        call = await hers.call<EnteredCall>("startCall", {
          conversationId: id,
        });
      });

      afterEach(async () => {
        hers.close();
        await sql.query("UPDATE people SET access = NULL WHERE id = $1", [
          member.id,
        ]);
        await sql.query("UPDATE member_permissions SET permissions = $1", [
          held,
        ]);
      });

      const answers = async (): Promise<number[]> => {
        const all = [
          await ask(`/calls/${call.id}/context?agentId=${agent.id}`),
          await reply(call.id),
          await handoff(call.id, "Resume a semana", member),
        ];
        await Promise.all(all.map(async (one) => await one.text()));
        return all.map((one) => one.status);
      };

      it.each<[string, () => Promise<unknown>]>([
        [
          "may not talk to agents",
          async () =>
            await sql.query(
              "UPDATE member_permissions SET permissions = array_remove(permissions, 'dm_agents')"
            ),
        ],
        [
          "doesn't see that agent",
          async () =>
            await sql.query("UPDATE people SET access = $2 WHERE id = $1", [
              member.id,
              { agents: [], channels: [], mode: "picked", sectors: [] },
            ]),
        ],
        [
          "had the device disconnected",
          async () =>
            await sql.query("DELETE FROM person_keys WHERE person_id = $1", [
              member.id,
            ]),
        ],
        [
          "is out of the call",
          async () =>
            await sql.query("DELETE FROM call_people WHERE call_id = $1", [
              call.id,
            ]),
        ],
      ])("gives the service nothing once she %s", async (_why, lose) => {
        await expect(answers()).resolves.toStrictEqual([200, 200, 200]);
        expect(asked.filter(isSpoken)).toHaveLength(1);
        await lose();
        await expect(answers()).resolves.toStrictEqual([409, 409, 409]);
        expect(asked.filter(isSpoken)).toHaveLength(1);
      });

      it.each(["open", "ending"])(
        "writes nothing said once she doesn't see the agent, in a call that is %s",
        async (state) => {
          const text = `Said while ${state}`;
          const kept = async (): Promise<number | null> => {
            const { rowCount } = await sql.query(
              "SELECT 1 FROM messages WHERE text = $1",
              [text]
            );
            return rowCount;
          };
          const line = { speaker: `u:${member.id}`, text };
          await sql.query("UPDATE calls SET state = $2 WHERE id = $1", [
            call.id,
            state,
          ]);
          await hear(call.id, { ...line, startMs: 5 });
          await expect(kept()).resolves.toBe(1);
          await sql.query("UPDATE people SET access = $2 WHERE id = $1", [
            member.id,
            { agents: [], channels: [], mode: "picked", sectors: [] },
          ]);
          await hear(call.id, { ...line, startMs: 9 });
          await expect(kept()).resolves.toBe(1);
        }
      );

      it("sends no answer that waited while she lost it", async () => {
        const seen: boolean[] = [];
        model = async ({ still }) => {
          seen.push((await still?.()) ?? false);
          await sql.query("DELETE FROM call_people WHERE call_id = $1", [
            call.id,
          ]);
          seen.push((await still?.()) ?? false);
          return { cut: false, ok: true, text: "" };
        };
        const answer = await reply(call.id);
        await answer.text();
        expect(seen).toStrictEqual([true, false]);
      });
    });

    it("stops an answer when the conversation is deleted", async () => {
      const call = await start();
      let over = false;
      model = async ({ wrote }, signal) => {
        wrote?.("Bom");
        await once(signal, "abort");
        over = true;
        return { ok: false, reason: "timeout" };
      };
      const answer = await reply(call.id);
      await page.call("deleteConversation", { id: dm });
      await waitFor("it to stop", () => over);
      await expect(answer.text()).resolves.toContain("reply_failed");
    });

    it("keeps the last words said, for a minute and no more", async () => {
      const call = await start();
      const line = { speaker: `u:${owner.id}`, startMs: 5, text: "Tchau." };
      voice.status = 500;
      const said = vi.spyOn(console, "error").mockImplementation(() => {});
      await page.call("leaveCall", { callId: call.id, entry: call.entry });
      await hear(call.id, line);
      await expect(written()).resolves.toStrictEqual(["person: Tchau."]);
      // A room that can't be closed is tried again and again.
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now + 61_000);
      await hear(call.id, { ...line, startMs: 9 });
      await expect(written()).resolves.toHaveLength(1);
      const { rowCount } = await sql.query(
        "SELECT 1 FROM calls WHERE id = $1 AND state = 'ending'",
        [call.id]
      );
      expect(rowCount).toBe(1);
      clock.mockRestore();
      said.mockRestore();
      voice.status = undefined;
    });

    it("reads no command in what was said, and tells nothing deleted or of a thread", async () => {
      const call = await start();
      const line = { speaker: `u:${owner.id}`, startMs: 5 };
      await hear(call.id, { ...line, text: "/goal Resume a semana" });
      await expect(written()).resolves.toStrictEqual([
        "person: Resume a semana",
      ]);
      await sql.query(
        "INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at, deleted_at) VALUES ($1, $2, 'person', $3, '', 1, 2)",
        [`deleted-${serial}`, dm, owner.id]
      );
      await sql.query(
        `INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at, thread_id)
         SELECT $1, $2, 'person', $3, 'In a thread', 3, id FROM messages WHERE conversation_id = $2 AND text = 'Resume a semana'`,
        [`thread-${serial}`, dm, owner.id]
      );
      const answer = await ask(`/calls/${call.id}/context?agentId=${agent.id}`);
      await expect(answer.json()).resolves.toMatchObject({ recentChat: [] });
    });

    it("gives nothing about an agent that isn't in the call", async () => {
      const call = await start();
      const another = await page.call<Agent>("createAgent", {
        handle: `outro-${serial}`,
        name: `Outro ${serial}`,
      });
      await expect(
        refusal(await ask(`/calls/${call.id}/context?agentId=${another.id}`))
      ).resolves.toStrictEqual([403, { error: { code: "call.agent_not_in" } }]);
      const spoken = await reply(call.id, another.id);
      expect(spoken.status).toBe(403);
    });

    it("tells who runs the server that the service can't be reached", async () => {
      const call = await start();
      const said = vi.spyOn(console, "error").mockImplementation(() => {});
      voice.status = 500;
      await handoff(call.id, "Resume a semana");
      await waitFor("it to be logged", () =>
        said.mock.calls.some((line) => /answered 500/u.test(String(line[1])))
      );
      expect(String(said.mock.calls.flat())).not.toContain("secret words");
      said.mockRestore();
      voice.status = undefined;
    });
  }
);
