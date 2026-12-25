// Who answers in a channel on PostgreSQL when a message mentions no one
// (docs/postgres-agents.md#when-no-one-is-mentioned), through signed-in pages:
// the choice, who may make it, when the lead is called and when it isn't, and
// what it says. The AI service is the test's own: nothing reaches the network.
// Real PostgreSQL in Docker: only with POSTGRES_PROOF=1.

/* oxlint-disable no-await-in-loop -- one installation is shared: its steps go in order */
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import type { PoolClient } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  test,
  vi,
} from "vitest";

import { limited } from "../src/core/postgres/ai-limit";
import { aiServices } from "../src/core/postgres/ai-services";
import { leadCalled, nothingToAdd } from "../src/core/postgres/channel-routing";
import type { SentMessage } from "../src/core/postgres/chat";
import { openAiService } from "../src/core/postgres/openai-responses";
import type { Transport } from "../src/core/postgres/openai-responses";
import { PostgresReports } from "../src/core/postgres/operations-reports";
import { serveChannels } from "../src/server/postgres-channels";
import { PostgresChatPages } from "../src/server/postgres-chat";
import { serveMessageEdits } from "../src/server/postgres-message-edits";
import type { AgentReplyView } from "../src/shared/agents";
import { L } from "../src/shared/lang";
import type { Snapshot } from "../src/shared/rpc";
import type {
  Agent,
  Conversation,
  Message,
  Person,
  PersonAccess,
} from "../src/shared/types";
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

const KEY = "fixture-ai-key-that-opens-nothing-1234";
const QUIET = "NOTHING_TO_ADD";
const LONGEST = 200;
const person = (id: string, name: string, role: Person["role"]): Person => ({
  about: "",
  id,
  name,
  role,
});
const owner = person(FIXTURE.owner, "Ana", "owner");
const admin = person("person-admin", "Caio", "admin");
const member = person(FIXTURE.member, "Bia", "member");
// Sees only the channels and agents given to them.
const narrow = person("person-narrow", "Enzo", "member");
const PICKED: PersonAccess = {
  agents: [],
  channels: [],
  mode: "picked",
  sectors: [],
};
const PEOPLE = new Map([owner, admin, member, narrow].map((p) => [p.id, p]));

const refusal = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "ok";
};

// The channel, as that page reads it.
const as = async (page: Page, id: string): Promise<Conversation> => {
  const { conversations } = await page.call<Snapshot>("snapshot");
  const conversation = conversations.find((c) => c.id === id);
  if (conversation === undefined) {
    throw new Error("No such channel");
  }
  return conversation;
};

// The replies in a conversation, as that page may follow them.
const views = async (page: Page, conversationId: string) =>
  await page.call<AgentReplyView[]>("agentReplies", { conversationId });

// The service says what the test wrote, or fails, once the test lets it go on.
const line = { asked: "", calls: 0, held: false, say: "Tudo certo.", up: true };
const transport: Transport = async (_url, { body }) => {
  line.calls += 1;
  line.asked = body;
  await waitFor("the service", () => !line.held);
  return {
    json: async () =>
      await Promise.resolve({
        output: [
          {
            content: [{ text: line.say, type: "output_text" }],
            type: "message",
          },
        ],
        status: "completed",
      }),
    status: line.up ? 200 : 500,
  };
};

test("a lead with nothing to add says so in one word, whatever goes with it", () => {
  expect(
    [
      QUIET,
      ` ${QUIET}.\n`,
      `**${QUIET}**`,
      QUIET.toLowerCase(),
      "",
      "Nothing to add",
    ].map(nothingToAdd)
  ).toStrictEqual([true, true, true, true, true, false]);
});

test("a message that already has its agent calls no lead, and asks the database nothing", async () => {
  const lead = "agent-lead";
  const conversation: Conversation = {
    answers: "lead",
    id: "ch",
    kind: "channel",
    lead,
    members: [lead],
    name: "vendas",
  };
  const message: Message = {
    at: 1,
    author: { id: owner.id, kind: "person" },
    conversationId: "ch",
    id: "m",
    text: "Pode ver isto?",
  };
  const query = vi.fn<() => Promise<never>>().mockRejectedValue(new Error("!"));
  // oxlint-disable-next-line no-unsafe-type-assertion -- all that `leadCalled` asks of it
  const client = { query } as unknown as PoolClient;
  const called = async (more: Partial<SentMessage>) =>
    await leadCalled(
      client,
      {
        conversation,
        message,
        ownerId: owner.id,
        person: owner,
        replyThreadId: undefined,
        team: true,
        ...more,
      },
      LONGEST
    );
  await expect(called({})).rejects.toThrow("!");
  query.mockClear();
  // Files go only to an agent named in the message.
  for (const more of [
    { shareFiles: true },
    { routineAgentId: lead },
    { taskAgentId: lead },
    { conversation: { ...conversation, archived: true } },
  ]) {
    await expect(called(more)).resolves.toBeUndefined();
  }
  expect(query).not.toHaveBeenCalled();
});

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "who answers in a channel when a message mentions no one",
  () => {
    let alpha: ProofInstallation;
    let root = "";
    let sql: Pool;
    let pool: Pool;
    let http: Server;
    let pages: PostgresChatPages;
    let base = "";
    let serial = 0;
    const open: Page[] = [];

    const pageOf = async (who: Person, at = base): Promise<Page> => {
      const page = await openPage(at, { "x-person": who.id });
      open.push(page);
      return page;
    };
    const make = async (boss: Page, testing = false): Promise<Agent> => {
      serial += 1;
      return await boss.call<Agent>("createAgent", {
        handle: `lead-${serial}`,
        name: `Lead ${serial}`,
        testing,
      });
    };
    const settle = async (): Promise<void> => {
      await pages.replies.idle();
      await pages.chat.idle();
    };
    // A new open channel with those agents, and the first of them leading it.
    const room = async (
      boss: Page,
      agents: Agent[],
      led = true
    ): Promise<string> => {
      serial += 1;
      const id = await boss.call<string>("createChannel", {
        agentIds: agents.map((a) => a.id),
        name: `room-${serial}`,
      });
      if (led) {
        await boss.call("setChannelAnswers", {
          agentId: agents[0]?.id,
          answers: "lead",
          id,
        });
      }
      return id;
    };
    const say = async (
      page: Page,
      conversationId: string,
      text: string,
      threadId?: string
    ): Promise<void> => {
      await page.call("sendMessage", { conversationId, text, threadId });
      await settle();
    };
    // What each agent said there, and why it was that one.
    const said = async (id: string) => {
      const { rows } = await sql.query<{
        author_id: string;
        picked: string | null;
        text: string;
        thread_id: string | null;
      }>(
        "SELECT author_id, picked, text, thread_id FROM messages WHERE conversation_id = $1 AND author_kind = 'agent' ORDER BY seq",
        [id]
      );
      return rows;
    };
    const replies = async (id: string) => {
      const { rows } = await sql.query<{
        agent_id: string;
        picked: string | null;
        reason: string | null;
        status: string;
      }>(
        "SELECT agent_id, picked, reason, status FROM agent_replies WHERE conversation_id = $1 ORDER BY created_at, id",
        [id]
      );
      return rows;
    };
    // Nothing left of the month's limit, or no limit.
    const limit = async (reached: boolean): Promise<void> => {
      await sql.query(
        reached
          ? "INSERT INTO ai_limit (tokens) VALUES (1)"
          : "DELETE FROM ai_limit"
      );
    };
    const messageOf = async (id: string, text: string): Promise<string> => {
      const { rows } = await sql.query<{ id: string }>(
        "SELECT id FROM messages WHERE conversation_id = $1 AND text = $2",
        [id, text]
      );
      return rows[0]?.id ?? "";
    };
    // What the month's usage says of answers and of leads that had none.
    const spent = async (who: Person) => {
      const usage = await new PostgresReports(pool).usage(who.id);
      const silent = usage.others?.find((o) => o.what === "leads");
      return { replies: usage.replies, silent: silent?.calls ?? 0 };
    };
    // Everyone but the owner away, or back.
    const alone = async (on: boolean): Promise<void> => {
      await sql.query("UPDATE people SET suspended_at = $2 WHERE id <> $1", [
        owner.id,
        on ? 1 : null,
      ]);
    };

    // Whom the subscription leaves out, when it serves only some.
    const leftOut = new Set<string | null>();
    // Signed-in pages over that database, answering `running` replies at a time.
    const serve = async (running: number) => {
      const service = openAiService({ TUCANO_OPENAI_API_KEY: KEY }, transport);
      if (service === undefined) {
        throw new Error("No such model");
      }
      const services = aiServices(limited(service, pool));
      const served = new PostgresChatPages(pool, revocationsOf(alpha), {
        agents: {
          limits: { input: LONGEST, running, timeoutMs: 30_000 },
          service: {
            ...services,
            resolve: async (db, choice, askedBy) =>
              askedBy.some((id) => leftOut.has(id))
                ? "account-private"
                : await services.resolve(db, choice, askedBy),
          },
        },
        installation: { name: "Pomar" },
        log: () => {},
      });
      serveChannels(served, pool);
      serveMessageEdits(served, pool);
      await served.start();
      const server = createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const who = PEOPLE.get(String(req.headers["x-person"]));
        if (who === undefined || !served.handles(url.pathname)) {
          res.writeHead(401).end();
          return;
        }
        served.handle(req, res, url, who);
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      // oxlint-disable-next-line no-unsafe-type-assertion -- it listens on a port, never on a pipe
      const { port } = server.address() as AddressInfo;
      return { at: `http://127.0.0.1:${port}`, server, served };
    };

    beforeAll(async () => {
      root = path.join(mkdtempSync(path.join(tmpdir(), "pg-lead-")), "proof");
      mkdirSync(root);
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("An installation is needed");
      }
      alpha = first;
      sql = new Pool(connection(alpha, "admin"));
      sql.on("error", () => {});
      for (const { id, name, role } of [admin, narrow]) {
        await sql.query(
          "INSERT INTO people (id, name, role, access, created_at) VALUES ($1, $2, $3, $4, 1)",
          [id, name, role, id === narrow.id ? PICKED : null]
        );
      }
      pool = await startInstallation(alpha);
      ({ at: base, served: pages, server: http } = await serve(1));
    }, 300_000);

    afterEach(async () => {
      Object.assign(line, { held: false, say: "Tudo certo.", up: true });
      leftOut.clear();
      await settle();
      for (const page of open.splice(0)) {
        page.close();
      }
    });

    afterAll(async () => {
      await pages?.stop();
      http?.closeAllConnections();
      http?.close();
      await pool?.end();
      await sql?.end();
      if (existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      discardRevocations(defaultRevocations(root));
    }, 120_000);

    it("changes nothing in a channel where nobody chose", async () => {
      const boss = await pageOf(owner);
      const agent = await make(boss);
      const id = await room(boss, [agent], false);
      await expect(as(boss, id)).resolves.not.toHaveProperty("answers");
      // In a team, people talk and no agent answers.
      await say(boss, id, "Bom dia");
      await expect(replies(id)).resolves.toStrictEqual([]);
      await alone(true);
      try {
        // Alone, the one agent fixed there does, as it always did.
        await say(boss, id, "Oi");
        await expect(said(id)).resolves.toMatchObject([
          { author_id: agent.id, picked: null, text: "Tudo certo." },
        ]);
        // Until the owner chooses that none does.
        await boss.call("setChannelAnswers", { answers: "mention", id });
        await say(boss, id, "De novo");
        await expect(said(id)).resolves.toHaveLength(1);
        // Not even called and refused: whoever wrote would be told so.
        await expect(replies(id)).resolves.toHaveLength(1);
        await say(boss, id, `@${agent.handle} e agora?`);
        await expect(said(id)).resolves.toHaveLength(2);
      } finally {
        await alone(false);
      }
    });

    it("has its lead answer anyone who sees it, and says why it was that agent", async () => {
      const boss = await pageOf(owner);
      const other = await pageOf(member);
      const lead = await make(boss);
      const id = await room(boss, [lead, await make(boss)]);
      await waitFor("the choice", async () => {
        const channel = await as(other, id);
        return channel.lead === lead.id && channel.answers === "lead";
      });
      await say(other, id, "Quando abre a loja?");
      await expect(said(id)).resolves.toMatchObject([
        { author_id: lead.id, picked: "lead", text: "Tudo certo." },
      ]);
      expect(line.asked).toContain("You are this channel's lead agent");
      // What nobody said to it is not for it to keep.
      expect(line.asked).toContain('"create_task"');
      expect(line.asked).not.toContain('"remember"');
      // On the page it arrives on, on a new one, and for whoever asked.
      const isAnswer = (m: Message): boolean =>
        m.conversationId === id && m.picked === "lead";
      const told = boss
        .events()
        .flatMap((e) => (e.type === "message" ? [e.message] : []));
      expect(told.some(isAnswer)).toBeTruthy();
      const later = await pageOf(member);
      const { messages } = await later.call<Snapshot>("snapshot");
      expect(messages.some(isAnswer)).toBeTruthy();
      await expect(
        other.call<AgentReplyView[]>("agentReplies", { conversationId: id })
      ).resolves.toMatchObject([{ picked: "lead", status: "done" }]);
      // One called by name was chosen by whoever wrote.
      await say(other, id, `@${lead.handle} e no domingo?`);
      const [, named] = await said(id);
      expect(named).toMatchObject({ author_id: lead.id, picked: null });
      expect(line.asked).not.toContain("You are this channel's lead agent");
      expect(line.asked).toContain('"remember"');
    });

    it("leaves it out of what is for someone else, and of what agents write", async () => {
      const boss = await pageOf(owner);
      const lead = await make(boss);
      const second = await make(boss);
      const id = await room(boss, [lead, second]);
      const before = line.calls;
      for (const text of [
        "@bia viu isso?",
        "@quem",
        "🎉",
        "...",
        "(@Bia) ok",
      ]) {
        await say(boss, id, text);
      }
      await expect(replies(id)).resolves.toStrictEqual([]);
      // Only who was named answers, and nobody answers the answer.
      await say(boss, id, `@${second.handle} me ajuda?`);
      await expect(said(id)).resolves.toMatchObject([{ author_id: second.id }]);
      expect(line.calls).toBe(before + 1);
      // An address or an @ inside code names no one.
      await say(boss, id, "Escreva para oi@exemplo.com");
      await say(boss, id, "O que faz `@media print`?");
      await expect(said(id)).resolves.toHaveLength(3);
    });

    it("goes on only in the threads it answered in", async () => {
      const boss = await pageOf(owner);
      const lead = await make(boss);
      const id = await room(boss, [lead]);
      await say(boss, id, "Primeira pergunta");
      const mine = await messageOf(id, "Primeira pergunta");
      await say(boss, id, "E a segunda?", mine);
      await expect(said(id)).resolves.toMatchObject([
        { picked: "lead", thread_id: mine },
        { picked: "lead", thread_id: mine },
      ]);
      line.say = QUIET;
      await say(boss, id, "Pessoal, almoço?");
      line.say = "Tudo certo.";
      await say(boss, id, "Eu topo", await messageOf(id, "Pessoal, almoço?"));
      await expect(replies(id)).resolves.toHaveLength(3);
      await expect(said(id)).resolves.toHaveLength(2);
    });

    it("may have nothing to add, and answers when it is asked again after a failure", async () => {
      const boss = await pageOf(owner);
      const lead = await make(boss);
      const id = await room(boss, [lead]);
      line.say = `${QUIET}.`;
      await say(boss, id, "Obrigado, gente");
      await expect(replies(id)).resolves.toStrictEqual([
        { agent_id: lead.id, picked: "lead", reason: null, status: "done" },
      ]);
      await expect(said(id)).resolves.toStrictEqual([]);

      // A failure is told to whoever wrote, and to nobody else.
      Object.assign(line, { say: "Agora sim.", up: false });
      await say(boss, id, "Que horas são?");
      const [failed] = await views(boss, id);
      expect(failed).toMatchObject({
        picked: "lead",
        reason: "unavailable",
        status: "failed",
      });
      await expect(views(await pageOf(admin), id)).resolves.toStrictEqual([]);
      await expect(said(id)).resolves.toStrictEqual([]);
      line.up = true;
      await boss.call("retryAgentReply", { id: failed?.id });
      await settle();
      expect(line.asked).not.toContain(QUIET);
      await expect(said(id)).resolves.toMatchObject([
        { picked: "lead", text: "Agora sim." },
      ]);
    });

    it("never stops a message it can't answer", async () => {
      const boss = await pageOf(owner);
      const lead = await make(boss);
      const id = await room(boss, [lead]);
      const before = line.calls;
      await say(boss, id, "a ".repeat(LONGEST));
      // Whoever doesn't see the agent, or may not call agents, talks as before.
      await sql.query("UPDATE people SET access = $2 WHERE id = $1", [
        narrow.id,
        { ...PICKED, channels: [id] },
      ]);
      const enzo = await pageOf(narrow);
      await expect(as(enzo, id)).resolves.not.toHaveProperty("lead");
      await expect(as(enzo, id)).resolves.toHaveProperty("answers", "lead");
      await say(enzo, id, "Alguém aí?");
      await sql.query(
        "UPDATE member_permissions SET permissions = array_remove(permissions, 'talk_to_agents')"
      );
      await say(await pageOf(member), id, "E eu?");
      await sql.query(
        "UPDATE member_permissions SET permissions = array_append(permissions, 'talk_to_agents')"
      );
      await boss.call("pauseAgents", { paused: true });
      await say(boss, id, "Na pausa");
      await boss.call("pauseAgents", { paused: false });
      await settle();
      expect(line.calls).toBe(before);
      await expect(replies(id)).resolves.toStrictEqual([]);
    });

    it("leaves the person's three places to the agents they call, and goes after them", async () => {
      const boss = await pageOf(owner);
      const lead = await make(boss);
      const id = await room(boss, [lead]);
      const before = line.calls;
      const send = async (text: string) =>
        await refusal(boss.call("sendMessage", { conversationId: id, text }));
      line.held = true;
      // Three already waiting for the lead: the fourth goes out without it.
      for (const text of ["um", "dois", "três", "quatro"]) {
        await expect(send(text)).resolves.toBe("ok");
      }
      await waitFor("the call", () => line.calls > before);
      await expect(replies(id)).resolves.toHaveLength(3);
      for (const text of ["cinco", "seis", "sete"]) {
        await expect(send(`@${lead.handle} ${text}`)).resolves.toBe("ok");
      }
      await expect(send(`@${lead.handle} oito`)).resolves.toBe(
        L("server.postgresAgents.busy")
      );
      line.held = false;
      await settle();
      const answers = await said(id);
      expect(answers.map((m) => m.picked)).toStrictEqual([
        "lead",
        null,
        null,
        null,
        "lead",
        "lead",
      ]);
    });

    it("reads one message at a time by itself, so what someone asks for starts at once", async () => {
      const busy = await serve(4);
      try {
        const boss = await pageOf(owner, busy.at);
        const bia = await pageOf(member, busy.at);
        const caio = await pageOf(admin, busy.at);
        const lead = await make(boss);
        const id = await room(boss, [lead]);
        const dm = await caio.call<string>("openDm", { agentId: lead.id });
        const before = line.calls;
        line.held = true;
        for (const page of [boss, bia]) {
          for (const text of ["Bom dia", "Choveu muito"]) {
            await page.call("sendMessage", { conversationId: id, text });
          }
        }
        await waitFor("the lead", () => line.calls === before + 1);
        for (const [conversationId, text] of [
          [dm, "Que horas são?"],
          [id, `@${lead.handle} e o frete?`],
        ]) {
          await caio.call("sendMessage", { conversationId, text });
        }
        // Those two go to the service while the lead still reads its first.
        await waitFor("what was asked", () => line.calls === before + 3);
        const now = await replies(id);
        const reading = now.filter((r) => r.picked !== null);
        expect(reading.map((r) => r.status).toSorted()).toStrictEqual([
          "pending",
          "pending",
          "pending",
          "running",
        ]);
        // None of them is lost: each is read once the one before it ended.
        line.held = false;
        await busy.served.replies.idle();
        expect(line.calls).toBe(before + 6);
      } finally {
        line.held = false;
        await busy.served.stop();
        busy.server.closeAllConnections();
        busy.server.close();
      }
    });

    it("leaves what someone asked for with its controls when it ends without a word", async () => {
      const boss = await pageOf(owner);
      const lead = await make(boss);
      const id = await room(boss, [lead]);
      line.up = false;
      await say(boss, id, `@${lead.handle} quanto deu?`);
      const [asked] = await views(boss, id);
      expect(asked).toMatchObject({ reason: "unavailable", status: "failed" });
      Object.assign(line, { say: QUIET, up: true });
      await say(boss, id, "ok");
      await expect(replies(id)).resolves.toHaveLength(2);
      await expect(views(boss, id)).resolves.toStrictEqual([asked]);
      // Nor does one stopped halfway, by taking the message back or giving it to someone else.
      for (const [text, method, change] of [
        ["Esquece", "deleteMessage", {}],
        ["Vou ver", "editMessage", { text: "@bia vou ver" }],
      ] as const) {
        const before = line.calls;
        line.held = true;
        await boss.call("sendMessage", { conversationId: id, text });
        await waitFor("the lead", () => line.calls > before);
        const messageId = await messageOf(id, text);
        await boss.call(method, { messageId, ...change });
        await expect(views(boss, id)).resolves.toStrictEqual([asked]);
        line.held = false;
        await settle();
      }
      line.say = "Deu dez.";
      await boss.call("retryAgentReply", { id: asked?.id });
      await settle();
      await expect(said(id)).resolves.toMatchObject([{}, { text: "Deu dez." }]);

      // One that can't be asked again isn't offered while the lead reads what came after it.
      line.up = false;
      await say(boss, id, `@${lead.handle} e agora?`);
      const messageId = await messageOf(id, `@${lead.handle} e agora?`);
      await boss.call("deleteMessage", { messageId });
      const [gone] = await views(boss, id);
      expect(gone).toMatchObject({
        attemptUnavailable: true,
        status: "failed",
      });
      const before = line.calls;
      Object.assign(line, { held: true, up: true });
      await boss.call("sendMessage", { conversationId: id, text: "Deixa" });
      await waitFor("the lead", () => line.calls > before);
      const [reading, ...earlier] = await views(boss, id);
      expect(reading).toMatchObject({ reading: true, status: "running" });
      expect(earlier[0]).toStrictEqual(gone);
    });

    it("tells whoever chooses the lead what keeps it from answering, and nobody else", async () => {
      const boss = await pageOf(owner);
      const lead = await make(boss);
      const id = await room(boss, [lead]);
      const caio = await pageOf(admin);
      const bia = await pageOf(member);
      const out = {
        agentId: lead.id,
        leadOut: true,
        reason: "spending-limit",
        status: "failed",
      };
      await limit(true);
      await say(bia, id, "Alguém viu o Enzo?");
      await say(bia, id, "Já achei");
      await limit(false);
      await expect(views(bia, id)).resolves.toStrictEqual([]);
      // The last one, even for an admin who never wrote there.
      for (const page of [boss, caio]) {
        await expect(views(page, id)).resolves.toMatchObject([
          { ...out, requestId: await messageOf(id, "Já achei") },
        ]);
      }
      // It answered since, whoever it was: it can again.
      line.say = QUIET;
      await say(caio, id, "Boa");
      await expect(views(boss, id)).resolves.toStrictEqual([]);

      // A subscription that serves only some still answers the others: it goes once whoever it left out is served.
      leftOut.add(member.id);
      await say(bia, id, "Valeu");
      await say(caio, id, "Até mais");
      await expect(views(bia, id)).resolves.toStrictEqual([]);
      await expect(views(boss, id)).resolves.toMatchObject([
        { ...out, reason: "account-private" },
      ]);
      leftOut.clear();
      await expect(views(boss, id)).resolves.toStrictEqual([]);
    });

    it("counts what the lead read in silence with what the AI does out of sight", async () => {
      const boss = await pageOf(owner);
      const id = await room(boss, [await make(boss)]);
      const readers = [owner, admin];
      const before = await Promise.all(readers.map(spent));
      line.say = QUIET;
      await say(await pageOf(member), id, "Valeu, pessoal");
      await say(boss, id, "Até amanhã");
      // The same for everyone who may read it: never who wrote, or where.
      await expect(Promise.all(readers.map(spent))).resolves.toStrictEqual(
        before.map((b) => ({ ...b, silent: b.silent + 2 }))
      );
    });

    it("spends from the month's limit, and stops at it without a word", async () => {
      const boss = await pageOf(owner);
      const id = await room(boss, [await make(boss)]);
      await limit(true);
      const before = line.calls;
      await say(boss, id, "Ainda dá?");
      await limit(false);
      expect(line.calls).toBe(before);
      await expect(replies(id)).resolves.toMatchObject([
        { reason: "spending-limit", status: "failed" },
      ]);
      await expect(said(id)).resolves.toStrictEqual([]);
    });

    it("stops answers on their way when the choice changes, and asks again before it publishes", async () => {
      const boss = await pageOf(owner);
      const lead = await make(boss);
      const second = await make(boss);
      const changes: [string, (id: string) => Promise<unknown>][] = [
        [
          "mention",
          async (id) =>
            await boss.call("setChannelAnswers", { answers: "mention", id }),
        ],
        [
          "lead",
          async (id) =>
            await boss.call("setChannelAnswers", {
              agentId: second.id,
              answers: "lead",
              id,
            }),
        ],
        [
          "mention",
          async (id) =>
            await boss.call("setChannelMembers", { agentIds: [second.id], id }),
        ],
      ];
      for (const [answers, change] of changes) {
        const id = await room(boss, [lead, second]);
        line.held = true;
        const before = line.calls;
        for (const text of ["com o serviço", "na fila"]) {
          await boss.call("sendMessage", { conversationId: id, text });
        }
        await waitFor("the call", () => line.calls > before);
        await change(id);
        line.held = false;
        await settle();
        const revoked = { reason: "revoked", status: "refused" };
        await expect(replies(id)).resolves.toMatchObject([revoked, revoked]);
        await expect(said(id)).resolves.toStrictEqual([]);
        await expect(as(boss, id)).resolves.toMatchObject({ answers });
      }
    });

    it("follows the agent: archived it waits, deleted the channel is back to mentions", async () => {
      const boss = await pageOf(owner);
      const lead = await make(boss);
      const id = await room(boss, [lead]);
      await boss.call("archiveAgent", { archived: true, id: lead.id });
      await say(boss, id, "Tem alguém?");
      await expect(replies(id)).resolves.toStrictEqual([]);
      await expect(as(boss, id)).resolves.toMatchObject({ lead: lead.id });
      await boss.call("archiveAgent", { archived: false, id: lead.id });
      await say(boss, id, "E agora?");
      await expect(said(id)).resolves.toHaveLength(1);
      await boss.call("archiveAgent", { archived: true, id: lead.id });
      await boss.call("deleteAgent", { id: lead.id });
      const channel = await as(boss, id);
      expect(channel).toMatchObject({ answers: "mention", members: [] });
      expect(channel).not.toHaveProperty("lead");
      // What it said keeps the reason.
      await expect(said(id)).resolves.toMatchObject([{ picked: "lead" }]);
    });

    it("isn't called by an edit, nor lost to one", async () => {
      const boss = await pageOf(owner);
      const lead = await make(boss);
      const id = await room(boss, [lead]);
      await say(boss, id, "@bia olha só");
      await boss.call("editMessage", {
        messageId: await messageOf(id, "@bia olha só"),
        text: "Olha só",
      });
      await settle();
      await expect(replies(id)).resolves.toStrictEqual([]);
      line.held = true;
      const before = line.calls;
      await boss.call("sendMessage", { conversationId: id, text: "Quanto é?" });
      await waitFor("the call", () => line.calls > before);
      await boss.call("editMessage", {
        messageId: await messageOf(id, "Quanto é?"),
        text: "Quanto custa?",
      });
      line.held = false;
      await settle();
      await expect(said(id)).resolves.toMatchObject([{ picked: "lead" }]);
    });

    it("steps back when an edit makes the message someone else's, or too long for it", async () => {
      const boss = await pageOf(owner);
      const id = await room(boss, [await make(boss)]);
      line.held = true;
      const before = line.calls;
      const edits = [
        ["Pode ver?", "@bia pode ver?"],
        ["Segue a ata", "ata ".repeat(1500).trim()],
        ["Na fila", "@bia, na fila"],
      ] as const;
      for (const [text] of edits) {
        await boss.call("sendMessage", { conversationId: id, text });
      }
      await waitFor("the call", () => line.calls > before);
      for (const [text, words] of edits) {
        const messageId = await messageOf(id, text);
        await expect(
          refusal(boss.call("editMessage", { messageId, text: words }))
        ).resolves.toBe("ok");
      }
      line.held = false;
      await settle();
      const ended = { reason: null, status: "cancelled" };
      await expect(replies(id)).resolves.toMatchObject([ended, ended, ended]);
      await expect(said(id)).resolves.toStrictEqual([]);
    });

    it("is chosen by whoever edits the channel, among the agents it can have", async () => {
      const boss = await pageOf(owner);
      const lead = await make(boss);
      const id = await room(boss, [lead], false);
      const choose = async (
        page: Page,
        agentId?: string,
        answers = "lead",
        channel = id
      ) =>
        await refusal(
          page.call("setChannelAnswers", { agentId, answers, id: channel })
        );
      const which = L("core.postgresChannels.chooseALead");
      const outside = await make(boss);
      const trial = await make(boss, true);
      for (const agentId of [undefined, outside.id, trial.id, "nobody"]) {
        await expect(choose(boss, agentId)).resolves.toBe(which);
      }
      await boss.call("archiveAgent", { archived: true, id: lead.id });
      await expect(choose(boss, lead.id)).resolves.toBe(which);
      await boss.call("archiveAgent", { archived: false, id: lead.id });
      await expect(choose(boss, lead.id, "auto")).resolves.not.toBe("ok");
      await expect(choose(await pageOf(member), lead.id)).resolves.toBe(
        L("core.people.onlyWhoeverCreatedTheChannel")
      );
      // Not one its creator doesn't see, nor in a conversation of two.
      const enzo = await pageOf(narrow);
      const theirs = await enzo.call<string>("createChannel", { name: "dele" });
      await boss.call("setChannelMembers", { agentIds: [lead.id], id: theirs });
      await expect(choose(enzo, lead.id, "lead", theirs)).resolves.toBe(which);
      const pair = await boss.call<string>("openPair", { personId: member.id });
      const dm = await boss.call<string>("openDm", { agentId: lead.id });
      for (const other of [pair, dm, "nowhere"]) {
        await expect(
          choose(boss, undefined, "mention", other)
        ).resolves.not.toBe("ok");
      }
      await expect(as(boss, id)).resolves.not.toHaveProperty("answers");

      // Saved once, however many times it is asked for.
      const news = (): number =>
        boss
          .events()
          .filter((e) => e.type === "conversation" && e.conversation.id === id)
          .length;
      const before = news();
      await expect(choose(await pageOf(admin), lead.id)).resolves.toBe("ok");
      await expect(choose(boss, lead.id)).resolves.toBe("ok");
      await settle();
      expect(news()).toBe(before + 1);
    });
  }
);
