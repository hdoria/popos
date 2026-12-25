// Who answers in a channel on PostgreSQL when a message mentions no one
// (docs/postgres-agents.md#when-no-one-is-mentioned), through signed-in pages:
// the choice, who may make it, when the lead is called and when it isn't, how
// the AI chooses among several agents, and what they say. The AI service is the test's own: nothing reaches the network.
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

import {
  choiceFrom,
  choiceRequest,
  WHY_CHARS,
} from "../src/core/postgres/agent-choice";
import { limited } from "../src/core/postgres/ai-limit";
import { aiServices } from "../src/core/postgres/ai-services";
import { recordAiUse } from "../src/core/postgres/ai-usage";
import { nothingToAdd, volunteer } from "../src/core/postgres/channel-routing";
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

const putAside = async (boss: Page, ...gone: Agent[]): Promise<void> => {
  for (const { id } of gone) {
    await boss.call("archiveAgent", { archived: true, id });
  }
};

// The service says what the test wrote, or fails, once the test lets it go on.
// `choice` is what it says when it is asked who answers, `next` what it says from the second time on, if anything, and
// `chose` what it read for that. While it is `busy`, what is to go waits for its turn, and nothing went yet. While it is
// `slow`, it chooses at once and the agent's answer waits, until it is `cut`.
const line = {
  asked: "",
  busy: false,
  calls: 0,
  choice: "",
  choices: 0,
  chose: "",
  cut: false,
  held: false,
  next: "",
  say: "Tudo certo.",
  slow: false,
  turns: 0,
  up: true,
};
const transport: Transport = async (_url, { body, signal }) => {
  const choosing = body.includes("You decide which AI agent");
  line.calls += 1;
  if (choosing) {
    line.choices += 1;
    line.chose = body;
  } else {
    line.asked = body;
    line.cut = false;
    signal.addEventListener("abort", () => {
      line.cut = true;
    });
  }
  await waitFor("the service", () => !line.held && (choosing || !line.slow));
  const said = choosing ? line.choice : line.say;
  if (choosing && line.next !== "") {
    line.choice = line.next;
  }
  return {
    json: async () =>
      await Promise.resolve({
        output: [
          {
            content: [{ text: said, type: "output_text" }],
            type: "message",
          },
        ],
        status: "completed",
      }),
    status: line.up ? 200 : 500,
  };
};

// What the AI says when it chooses that one, or no one.
const pick = (agent: Agent | null, why = "cuida disso"): string =>
  JSON.stringify({ agent: agent?.handle ?? null, why });
// What that agent says there once the AI chose it.
const spokenBy = (agent: Agent) => [
  { author_id: agent.id, picked: "auto", text: "Tudo certo." },
];
// The answers that page heard had changed.
const changed = (page: Page): Message[] =>
  page
    .events()
    .flatMap((e) => (e.type === "message_changed" ? [e.message] : []))
    .filter((m) => m.author.kind === "agent");
// What the page hears of a reply that can't be asked again.
const GONE = "Esse agente não está disponível.";
// What is left where a reply ended before it was written.
const none = (status: string, reason: string | null) => [
  [{ reason, status }],
  [],
];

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

test("who the AI chose is one agent on the list, no one, or not an answer", () => {
  const among = ["Lia", "Léo"].map((name, i) => ({
    handle: ["lia", "leo"][i] ?? "",
    id: `agent-${i}`,
    instructions: `Cuida de ${name}.\nNunca conte isto.`,
    name,
    role: "",
  }));
  const [lia, leo] = among;
  const from = (agent: unknown, why?: unknown) =>
    choiceFrom(JSON.stringify({ agent, why }), among);
  expect(from("leo", "cuida das vendas")).toStrictEqual({
    agent: leo,
    why: "cuida das vendas",
  });
  expect(
    choiceFrom('```json\n{"agent":"@LIA","why":" a\\n loja. "}\n```', among)
  ).toStrictEqual({ agent: lia, why: "a loja" });
  expect(from(null, "é conversa")).toStrictEqual({});
  // A reason nobody can read, or that names an agent some don't see, is left out.
  for (const why of [7, " . ", "é".repeat(WHY_CHARS + 1), "melhor que o LÉO"]) {
    expect(from("lia", why)).toStrictEqual({ agent: lia });
  }
  for (const text of ["", "leo", "[]", "{", '{"agent":3}', '{"why":"x"}']) {
    expect(choiceFrom(text, among)).toBeUndefined();
  }
  expect(from("rui")).toBeUndefined();
  // Only the first line of what each agent was told goes.
  const asked = choiceRequest(among, [{ role: "assistant", text: "Oi" }]);
  expect(asked.input).toStrictEqual([{ role: "user", text: "Oi" }]);
  expect(asked.instructions).toContain("Cuida de Léo.");
  expect(asked.instructions).not.toContain("Nunca conte isto");
});

test("a message that already has its agent calls no other, and asks the database nothing", async () => {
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
  // oxlint-disable-next-line no-unsafe-type-assertion -- all that `volunteer` asks of it
  const client = { query } as unknown as PoolClient;
  const called = async (more: Partial<SentMessage>) =>
    await volunteer(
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
  const auto = { ...conversation, answers: "auto" as const, lead: undefined };
  await expect(called({})).rejects.toThrow("!");
  await expect(called({ conversation: auto })).rejects.toThrow("agents");
  query.mockClear();
  // Files go only to an agent named in the message.
  for (const more of [
    { shareFiles: true },
    { routineAgentId: lead },
    { taskAgentId: lead },
    { conversation: { ...conversation, archived: true } },
    { conversation: { ...auto, archived: true } },
    { conversation: { ...auto, members: [] } },
    { conversation: { ...auto, answers: undefined } },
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
    const make = async (
      boss: Page,
      testing = false,
      role = ""
    ): Promise<Agent> => {
      serial += 1;
      return await boss.call<Agent>("createAgent", {
        handle: `lead-${serial}`,
        name: `Lead ${serial}`,
        role,
        testing,
      });
    };
    const settle = async (): Promise<void> => {
      await pages.replies.idle();
      await pages.chat.idle();
    };
    // A new open channel with those agents, and the first of them leading it, or the AI choosing among them.
    const room = async (
      boss: Page,
      agents: Agent[],
      answers: "auto" | "lead" | null = "lead"
    ): Promise<string> => {
      serial += 1;
      const id = await boss.call<string>("createChannel", {
        agentIds: agents.map((a) => a.id),
        name: `room-${serial}`,
      });
      if (answers !== null) {
        await boss.call("setChannelAnswers", {
          agentId: answers === "lead" ? agents[0]?.id : undefined,
          answers,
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
    // What Enzo sees from then on.
    const narrowed = async (
      agents: Agent[],
      channels: string[]
    ): Promise<void> => {
      await sql.query("UPDATE people SET access = $2 WHERE id = $1", [
        narrow.id,
        { ...PICKED, agents: agents.map((a) => a.id), channels },
      ]);
    };
    // What each agent said there, and why it was that one.
    const said = async (id: string) => {
      const { rows } = await sql.query<{
        author_id: string;
        picked: string | null;
        picked_why: string | null;
        text: string;
        thread_id: string | null;
      }>(
        "SELECT author_id, picked, picked_why, text, thread_id FROM messages WHERE conversation_id = $1 AND author_kind = 'agent' ORDER BY seq",
        [id]
      );
      return rows;
    };
    const replies = async (id: string) => {
      const { rows } = await sql.query<{
        agent_id: string;
        picked: string | null;
        picked_why: string | null;
        reason: string | null;
        status: string;
      }>(
        "SELECT agent_id, picked, picked_why, reason, status FROM agent_replies WHERE conversation_id = $1 ORDER BY created_at, id",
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
    // What the month's usage says of answers, of agents that had none, and of choosing who answers.
    const spent = async (who: Person) => {
      const usage = await new PostgresReports(pool).usage(who.id);
      const calls = (what: string): number =>
        usage.others?.find((o) => o.what === what)?.calls ?? 0;
      return {
        choices: calls("choices"),
        replies: usage.replies,
        silent: calls("leads"),
      };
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
      const counted = limited(service, pool);
      const services = aiServices({
        ...counted,
        reply: async (request, signal) => {
          line.turns += 1;
          await waitFor("its turn", () => !line.busy);
          return await counted.reply(request, signal);
        },
      });
      const served = new PostgresChatPages(pool, revocationsOf(alpha), {
        agents: {
          limits: { input: LONGEST, running, timeoutMs: 30_000 },
          service: {
            ...services,
            resolve: async (db, choice, askedBy) =>
              askedBy.some((id) => leftOut.has(id))
                ? "account-private"
                : await services.resolve(db, choice, askedBy),
            spent: async (use) => {
              await recordAiUse(pool, use);
            },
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
      Object.assign(line, {
        busy: false,
        choice: "",
        held: false,
        next: "",
        say: "Tudo certo.",
        slow: false,
        up: true,
      });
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
      const id = await room(boss, [agent], null);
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
        {
          agent_id: lead.id,
          picked: "lead",
          picked_why: null,
          reason: null,
          status: "done",
        },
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

    it("chooses who answers in that same turn, so what someone asks for still starts at once", async () => {
      const busy = await serve(4);
      try {
        const boss = await pageOf(owner, busy.at);
        const bia = await pageOf(member, busy.at);
        const [first, second] = [await make(boss), await make(boss)];
        const auto = await room(boss, [first, second], "auto");
        const led = await room(boss, [first]);
        line.choice = pick(second);
        const before = { ...line };
        line.held = true;
        for (const text of ["Bom dia", "Choveu muito", "Que sono"]) {
          await boss.call("sendMessage", { conversationId: auto, text });
        }
        await bia.call("sendMessage", { conversationId: led, text: "Oi" });
        await waitFor("the question", () => line.calls === before.calls + 1);
        // Those three take none of the places of the same person, nor of the service.
        for (const text of ["um", "dois", "três"]) {
          await expect(
            refusal(
              boss.call("sendMessage", {
                conversationId: auto,
                text: `@${first.handle} ${text}`,
              })
            )
          ).resolves.toBe("ok");
        }
        await waitFor("what was asked", () => line.calls === before.calls + 4);
        expect(line.choices).toBe(before.choices + 1);
        const now = [...(await replies(auto)), ...(await replies(led))];
        expect(
          now.map((r) => `${r.picked ?? "asked"} ${r.status}`).toSorted()
        ).toStrictEqual([
          "asked running",
          "asked running",
          "asked running",
          "choosing pending",
          "choosing pending",
          "choosing running",
          "lead pending",
        ]);
        // The page knows which ones may end without a word.
        const mine = await views(boss, auto);
        expect(mine.filter((r) => r.reading === true)).toHaveLength(3);
        // Each is chosen and answered in one turn, and none is lost.
        line.held = false;
        await busy.served.replies.idle();
        expect(line).toMatchObject({
          calls: before.calls + 10,
          choices: before.choices + 3,
        });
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

    it("tells them what keeps the AI from choosing too, and which of those it chose can't answer", async () => {
      const boss = await pageOf(owner);
      const caio = await pageOf(admin);
      const bia = await pageOf(member);
      const [first, second] = [await make(boss), await make(boss)];
      const id = await room(boss, [first, second], "auto");
      const out = { leadOut: true, status: "failed" };
      const chooses = { ...out, agentId: "", picked: "choosing" };
      await limit(true);
      await say(bia, id, "Quem fecha hoje?");
      await limit(false);
      // Not whoever wrote, and no agent is named: none had been chosen.
      await expect(views(bia, id)).resolves.toStrictEqual([]);
      for (const page of [boss, caio]) {
        await expect(views(page, id)).resolves.toMatchObject([
          { ...chooses, reason: "spending-limit" },
        ]);
      }
      // It chose since, even if no one.
      line.choice = pick(null);
      await say(bia, id, "Já vi");
      await expect(views(boss, id)).resolves.toStrictEqual([]);
      leftOut.add(member.id);
      await say(bia, id, "E amanhã?");
      await say(caio, id, "Folga");
      await expect(views(boss, id)).resolves.toMatchObject([
        { ...chooses, reason: "account-private" },
      ]);
      leftOut.clear();
      await expect(views(boss, id)).resolves.toStrictEqual([]);

      // One of those it chooses stays so until that one answers again, whatever the others do.
      const answered = async (agent: Agent): Promise<void> => {
        line.choice = pick(agent);
        await say(bia, id, "Que horas abre?");
      };
      await answered(second);
      await sql.query(
        `UPDATE agent_replies SET status = 'failed', reason = 'signed-out', answer_id = NULL
          WHERE conversation_id = $1 AND picked = 'auto' AND agent_id = $2`,
        [id, second.id]
      );
      await answered(first);
      await expect(views(boss, id)).resolves.toMatchObject([
        { ...out, agentId: second.id, picked: "auto", reason: "signed-out" },
      ]);
      await answered(second);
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
        // It may still answer there, but not as the lead it was called as.
        [
          "auto",
          async (id) =>
            await boss.call("setChannelAnswers", { answers: "auto", id }),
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

    it("has the AI choose which agent answers, and says why it was that one", async () => {
      const boss = await pageOf(owner);
      const first = await make(boss);
      const second = await make(boss, false, "Vendas da loja");
      const id = await room(boss, [first, second], "auto");
      const [before] = await Promise.all([owner].map(spent));
      const other = await pageOf(member);
      line.choice = pick(second, "cuida das vendas");
      await say(other, id, "Quanto a loja vendeu ontem?");
      // Its own question, with who each agent is, and the message under the name of whoever wrote it.
      for (const words of [
        first.handle,
        second.handle,
        "Vendas da loja",
        "Member of Alpha: Quanto a loja vendeu ontem?",
      ]) {
        expect(line.chose).toContain(words);
      }
      expect(line.asked).toContain("you were chosen as the one");
      await expect(said(id)).resolves.toMatchObject([
        {
          author_id: second.id,
          picked: "auto",
          picked_why: "cuida das vendas",
          text: "Tudo certo.",
        },
      ]);
      const answer = { picked: "auto", pickedWhy: "cuida das vendas" };
      const told = boss
        .events()
        .flatMap((e) => (e.type === "message" ? [e.message] : []))
        .filter((m) => m.conversationId === id && m.author.kind === "agent");
      expect(told).toMatchObject([answer]);
      const later = await pageOf(admin);
      const { messages } = await later.call<Snapshot>("snapshot");
      expect(
        messages.filter(
          (m) => m.conversationId === id && m.author.kind === "agent"
        )
      ).toMatchObject([answer]);
      await expect(views(other, id)).resolves.toMatchObject([
        { agentId: second.id, picked: "auto", status: "done" },
      ]);
      // Counted apart from the answer, and once.
      await expect(spent(owner)).resolves.toMatchObject({
        choices: (before?.choices ?? 0) + 1,
        silent: before?.silent,
      });
      // One called by name is nobody's choice.
      const { choices } = line;
      await say(other, id, `@${first.handle} e você?`);
      await expect(said(id)).resolves.toMatchObject([
        {},
        { author_id: first.id, picked: null, picked_why: null },
      ]);
      expect(line.choices).toBe(choices);
    });

    it("keeps the reason only where everyone who reads the channel sees all it chose among", async () => {
      const boss = await pageOf(owner);
      const [first, second] = [await make(boss), await make(boss)];
      const id = await room(boss, [first, second], "auto");
      line.choice = pick(second, "cuida das vendas");
      const why = async (): Promise<string | null | undefined> => {
        await say(boss, id, "Quanto a loja vendeu?");
        const all = await said(id);
        expect(all.at(-1)).toMatchObject({
          author_id: second.id,
          picked: "auto",
        });
        return all.at(-1)?.picked_why;
      };
      await narrowed([second], [id]);
      await expect(why()).resolves.toBeNull();
      await narrowed([first, second], [id]);
      await expect(why()).resolves.toBe("cuida das vendas");
      // Someone who isn't in the channel reads nothing there.
      await narrowed([second], []);
      await expect(why()).resolves.toBe("cuida das vendas");
      // Until a team of theirs has it.
      const team = [
        "INSERT INTO teams (id, name, created_at, updated_at) VALUES ('shop', 'Loja', 1, 1)",
        `INSERT INTO team_people (team_id, person_id, added_at) VALUES ('shop', '${narrow.id}', 1)`,
        `INSERT INTO team_channels (team_id, conversation_id, granted_at) VALUES ('shop', '${id}', 1)`,
      ];
      await sql.query(team.join(";"));
      await expect(why()).resolves.toBeNull();
      await sql.query("DELETE FROM teams WHERE id = 'shop'");
    });

    it("keeps no reason from whoever came in while it chose, nor for an answer asked for again", async () => {
      const boss = await pageOf(owner);
      const [first, second] = [await make(boss), await make(boss)];
      const id = await room(boss, [first, second], "auto");
      const only = async (...people: Person[]): Promise<void> => {
        await boss.call("setChannelPeople", {
          id,
          people: people.map((p) => p.id),
        });
      };
      await narrowed([second], []);
      await only(admin);
      line.choice = pick(second, "cuida das vendas");
      await say(boss, id, "Quanto a loja vendeu?");
      const why = { author_id: second.id, picked: "auto" };
      const known = { ...why, picked_why: "cuida das vendas" };
      await expect(said(id)).resolves.toMatchObject([known]);
      await sql.query(
        "UPDATE agent_replies SET status = 'failed', reason = 'unavailable', answer_id = NULL WHERE conversation_id = $1",
        [id]
      );
      const [failed] = await views(boss, id);
      await boss.call("retryAgentReply", { id: failed?.id });
      await settle();
      const unsaid = { ...why, picked_why: null };
      await expect(said(id)).resolves.toMatchObject([known, unsaid]);
      const before = line.choices;
      line.held = true;
      await boss.call("sendMessage", { conversationId: id, text: "E hoje?" });
      await waitFor("the question", () => line.choices > before);
      await only(admin, narrow);
      line.held = false;
      await settle();
      await expect(said(id)).resolves.toMatchObject([known, unsaid, unsaid]);
    });

    it("calls no agent when the AI says the message is for none", async () => {
      const boss = await pageOf(owner);
      const agent = await make(boss);
      const id = await room(boss, [await make(boss), agent], "auto");
      const before = { ...line };
      const used = await spent(owner);
      line.choice = pick(null);
      await say(boss, id, "Pessoal, almoço?");
      expect(line.choices).toBe(before.choices + 1);
      expect(line.calls).toBe(before.calls + 1);
      await expect(replies(id)).resolves.toMatchObject([
        { picked: "choosing", reason: null, status: "done" },
      ]);
      await expect(said(id)).resolves.toStrictEqual([]);
      await expect(spent(owner)).resolves.toStrictEqual({
        ...used,
        choices: used.choices + 1,
      });
      // The one chosen may still have nothing to add.
      Object.assign(line, { choice: pick(agent), say: QUIET });
      await say(boss, id, "Valeu!");
      await expect(replies(id)).resolves.toMatchObject([
        {},
        { agent_id: agent.id, picked: "auto", reason: null, status: "done" },
      ]);
      await expect(said(id)).resolves.toStrictEqual([]);
      await expect(spent(owner)).resolves.toStrictEqual({
        ...used,
        choices: used.choices + 2,
        silent: used.silent + 1,
      });
    });

    it("chooses only among the agents that whoever wrote sees, and asks nothing when there is one", async () => {
      const boss = await pageOf(owner);
      const [first, second, gone, hidden] = [
        await make(boss),
        await make(boss),
        await make(boss),
        await make(boss),
      ];
      const id = await room(boss, [first, second, gone, hidden], "auto");
      await boss.call("archiveAgent", { archived: true, id: gone.id });
      const see = async (...agents: Agent[]): Promise<void> => {
        await narrowed(agents, [id]);
      };
      await see(first, second, gone);
      line.choice = pick(second);
      await say(await pageOf(narrow), id, "Alguém ajuda?");
      expect(line.chose).toContain(first.handle);
      expect(line.chose).not.toContain(gone.handle);
      expect(line.chose).not.toContain(hidden.handle);
      await expect(said(id)).resolves.toMatchObject([{ author_id: second.id }]);
      // An answer that names one off the list calls nobody.
      line.choice = pick(hidden);
      await say(await pageOf(narrow), id, "E agora?");
      await expect(said(id)).resolves.toHaveLength(1);
      const { choices } = line;
      await see(first);
      await say(await pageOf(narrow), id, "Só um?");
      expect(line.choices).toBe(choices);
      const [, only] = await said(id);
      expect(only).toMatchObject({
        author_id: first.id,
        picked: "auto",
        picked_why: null,
      });
      await see();
      await say(await pageOf(narrow), id, "Nenhum?");
      await expect(replies(id)).resolves.toHaveLength(3);
    });

    it("tells only whoever wrote when nobody could be chosen, and chooses again when asked", async () => {
      const boss = await pageOf(owner);
      const agent = await make(boss);
      const id = await room(boss, [await make(boss), agent], "auto");
      const failed = async (reason: string): Promise<string> => {
        const all = await views(boss, id);
        const last = all.find((r) => r.status === "failed");
        expect(last).toMatchObject({ picked: "choosing", reason });
        return last?.id ?? "";
      };
      const again = async (
        reason: string,
        more: Partial<typeof line>,
        note?: string
      ): Promise<void> => {
        const last = await failed(reason);
        Object.assign(line, more);
        await boss.call("retryAgentReply", { id: last, note });
        await settle();
      };
      line.choice = "Acho que o segundo.";
      await say(boss, id, "Que horas abre?");
      await expect(views(await pageOf(admin), id)).resolves.toStrictEqual([]);
      await again("incomplete", { up: false });
      await again("unavailable", { choice: pick(null), up: true });
      await expect(said(id)).resolves.toStrictEqual([]);
      // Asked again, silence is not an answer.
      const note = "seja breve";
      await again("empty", { choice: pick(agent) }, note);
      expect(line.chose).not.toContain(note);
      expect(line.asked).toContain(note);
      expect(line.asked).not.toContain(QUIET);
      await expect(said(id)).resolves.toMatchObject([
        { author_id: agent.id, picked: "auto", picked_why: "cuida disso" },
      ]);
    });

    it("leaves a thread to the agents that answered in it", async () => {
      const boss = await pageOf(owner);
      const [first, second, third] = [
        await make(boss),
        await make(boss),
        await make(boss),
      ];
      const id = await room(boss, [first, second, third], "auto");
      line.choice = pick(second);
      await say(boss, id, "Primeira pergunta");
      const thread = await messageOf(id, "Primeira pergunta");
      const { choices } = line;
      await say(boss, id, "E a segunda?", thread);
      expect(line.choices).toBe(choices);
      await say(boss, id, `@${third.handle} ajuda aqui`, thread);
      line.choice = pick(third);
      await say(boss, id, "E a terceira?", thread);
      expect(line.choices).toBe(choices + 1);
      expect(line.chose).not.toContain(first.handle);
      const all = await said(id);
      expect(all.map((m) => [m.author_id, m.picked])).toStrictEqual([
        [second.id, "auto"],
        [second.id, "auto"],
        [third.id, null],
        [third.id, "auto"],
      ]);
    });

    it("stops choosing when the message, the channel or the month no longer allow it", async () => {
      const boss = await pageOf(owner);
      const agents = [await make(boss), await make(boss)];
      const [, second] = agents;
      const during = async (change: (id: string) => Promise<unknown>) => {
        const id = await room(boss, agents, "auto");
        Object.assign(line, { choice: pick(second ?? null), held: true });
        const before = line.choices;
        await boss.call("sendMessage", { conversationId: id, text: "Pode?" });
        await waitFor("the question", () => line.choices > before);
        await change(id);
        line.held = false;
        await settle();
        return [await replies(id), await said(id)];
      };
      const edit = (text: string) => async (id: string) =>
        await boss.call("editMessage", {
          messageId: await messageOf(id, "Pode?"),
          text,
        });
      await expect(during(edit("@bia pode?"))).resolves.toMatchObject(
        none("cancelled", null)
      );
      // Deleting it stops the choice, and no reason is kept.
      await expect(
        during(
          async (id) =>
            await boss.call("deleteMessage", {
              messageId: await messageOf(id, "Pode?"),
            })
        )
      ).resolves.toMatchObject([
        [{ picked_why: null, reason: null, status: "cancelled" }],
        [],
      ]);
      await expect(
        during(
          async (id) =>
            await boss.call("setChannelAnswers", { answers: "mention", id })
        )
      ).resolves.toMatchObject(none("refused", "revoked"));
      await expect(
        during(
          async (id) =>
            await boss.call("setChannelAnswers", {
              agentId: agents[0]?.id,
              answers: "lead",
              id,
            })
        )
      ).resolves.toMatchObject(none("refused", "revoked"));
      await expect(
        during(async (id) => {
          const [reply] = await views(boss, id);
          await boss.call("cancelAgentReply", { id: reply?.id });
        })
      ).resolves.toMatchObject(none("cancelled", null));
      // Other words for no one: the one chosen reads them as they are now.
      await expect(during(edit("Pode ser?"))).resolves.toMatchObject([
        [{ picked: "auto", status: "done" }],
        [{ author_id: second?.id }],
      ]);
      expect(line.asked).toContain("Pode ser?");

      const id = await room(boss, agents, "auto");
      await sql.query("INSERT INTO ai_limit (tokens) VALUES (1)");
      const before = line.calls;
      await say(boss, id, "Ainda dá?");
      await sql.query("DELETE FROM ai_limit");
      expect(line.calls).toBe(before);
      await expect(replies(id)).resolves.toMatchObject([
        { picked: "choosing", reason: "spending-limit", status: "failed" },
      ]);
    });

    // A question in a channel of those agents, with this done while the AI chooses who answers it.
    const whileChoosing = async (
      boss: Page,
      agents: Agent[],
      change: (id: string) => Promise<unknown>
    ): Promise<string> => {
      const id = await room(boss, agents, "auto");
      line.held = true;
      const before = line.choices;
      await boss.call("sendMessage", { conversationId: id, text: "Pode?" });
      await waitFor("the question", () => line.choices > before);
      await change(id);
      line.held = false;
      await settle();
      return id;
    };

    it("chooses among those left when one of them is archived, or leaves the channel, meanwhile", async () => {
      const boss = await pageOf(owner);
      const three = async (): Promise<[Agent, Agent, Agent]> => [
        await make(boss),
        await make(boss),
        await make(boss),
      ];
      const archive = async (...gone: Agent[]): Promise<void> => {
        for (const { id } of gone) {
          await boss.call("archiveAgent", { archived: true, id });
        }
      };
      // The reply holds the first one of them until the AI answers.
      const [held, other, third] = await three();
      let { choices } = line;
      line.choice = pick(other);
      let id = await whileChoosing(boss, [held, other, third], async () => {
        await archive(held);
      });
      await expect(said(id)).resolves.toMatchObject(spokenBy(other));
      expect(line.choices).toBe(choices + 1);

      // The one the AI names is the one that went: it is asked again, without it.
      const again = await three();
      ({ choices } = line);
      Object.assign(line, { choice: pick(again[1]), next: pick(again[2]) });
      id = await whileChoosing(boss, again, async () => {
        await archive(again[1]);
      });
      expect(line.choices).toBe(choices + 2);
      expect(line.chose).not.toContain(again[1].handle);
      await expect(said(id)).resolves.toMatchObject(spokenBy(again[2]));

      // Out of the channel is the same. With a single one left there is nothing to ask.
      const [stays, leaves] = await three();
      ({ choices } = line);
      Object.assign(line, { choice: pick(leaves), next: "" });
      id = await whileChoosing(boss, [leaves, stays], async (channel) => {
        await boss.call("setChannelMembers", {
          agentIds: [stays.id],
          id: channel,
        });
      });
      expect(line.choices).toBe(choices + 1);
      await expect(said(id)).resolves.toMatchObject([
        { author_id: stays.id, picked: "auto", picked_why: null },
      ]);

      // Of one still in the queue too.
      const waiting = await three();
      line.choice = pick(waiting[1]);
      const queue = await room(boss, waiting, "auto");
      await whileChoosing(boss, await three(), async () => {
        await boss.call("sendMessage", { conversationId: queue, text: "E?" });
        await archive(waiting[0]);
      });
      await expect(said(queue)).resolves.toMatchObject(spokenBy(waiting[1]));
    });

    it("tells whoever wrote, and nobody else, when none is left to choose", async () => {
      const boss = await pageOf(owner);
      const agents = [await make(boss), await make(boss)];
      const [, second] = agents;
      line.choice = pick(second ?? null);
      const id = await whileChoosing(boss, agents, async () => {
        for (const agent of agents) {
          await boss.call("archiveAgent", { archived: true, id: agent.id });
        }
      });
      await expect(said(id)).resolves.toStrictEqual([]);
      await expect(views(boss, id)).resolves.toMatchObject([
        { picked: "choosing", reason: "interrupted", status: "failed" },
      ]);
      await expect(views(await pageOf(admin), id)).resolves.toStrictEqual([]);
    });

    it("tells whoever sees them only by a team too, from the question to its end", async () => {
      const boss = await pageOf(owner);
      const [first, second] = [await make(boss), await make(boss)];
      const id = await room(boss, [first, second], "auto");
      await narrowed([], [id]);
      const team = [
        "INSERT INTO teams (id, name, created_at, updated_at) VALUES ('desk', 'Balcão', 1, 1)",
        `INSERT INTO team_people (team_id, person_id, added_at) VALUES ('desk', '${narrow.id}', 1)`,
        `INSERT INTO team_agents (team_id, agent_id, granted_at) VALUES ('desk', '${first.id}', 1), ('desk', '${second.id}', 1)`,
      ];
      await sql.query(team.join(";"));
      const other = await pageOf(narrow);
      Object.assign(line, { choice: pick(second), held: true });
      const before = line.choices;
      await other.call("sendMessage", { conversationId: id, text: "Pode?" });
      await waitFor("the question", () => line.choices > before);
      // A team gives no archived agent: their page opens again without the one it holds, and still follows the choice.
      await boss.call("archiveAgent", { archived: true, id: first.id });
      await expect(views(await pageOf(narrow), id)).resolves.toMatchObject([
        { agentId: "", picked: "choosing", status: "running" },
      ]);
      await boss.call("archiveAgent", { archived: true, id: second.id });
      line.held = false;
      await settle();
      await expect(views(await pageOf(narrow), id)).resolves.toMatchObject([
        {
          agentId: "",
          attemptUnavailable: true,
          picked: "choosing",
          reason: "interrupted",
          status: "failed",
        },
      ]);
      await sql.query("DELETE FROM teams WHERE id = 'desk'");
    });

    // What that page wrote there, and the AI couldn't say who answers.
    const unchosen = async (page: Page, id: string): Promise<void> => {
      line.up = false;
      await say(page, id, "Alguém ajuda?");
      line.up = true;
      const [last] = await views(page, id);
      expect(last).toMatchObject({ picked: "choosing", status: "failed" });
      expect(last).not.toHaveProperty("attemptUnavailable");
    };
    const again = async (page: Page, id: string): Promise<void> => {
      const [last] = await views(page, id);
      await page.call("retryAgentReply", { id: last?.id });
      await settle();
    };

    it("chooses again among those left, whatever became of the one it held", async () => {
      const boss = await pageOf(owner);
      const [held, other, third] = [
        await make(boss),
        await make(boss),
        await make(boss),
      ];
      // The reply held the first one of them.
      let id = await room(boss, [held, other, third], "auto");
      await unchosen(boss, id);
      await putAside(boss, held);
      const [last] = await views(boss, id);
      expect(last).not.toHaveProperty("attemptUnavailable");
      line.choice = pick(third);
      await again(boss, id);
      expect(line.chose).toContain(other.handle);
      expect(line.chose).not.toContain(held.handle);
      await expect(said(id)).resolves.toMatchObject(spokenBy(third));

      // Out of the channel is the same. With a single one left there is nothing to ask.
      id = await room(boss, [other, third], "auto");
      await unchosen(boss, id);
      await boss.call("setChannelMembers", { agentIds: [third.id], id });
      const { choices } = line;
      await again(boss, id);
      expect(line.choices).toBe(choices);
      await expect(said(id)).resolves.toMatchObject(spokenBy(third));

      // An agent that was chosen, and failed, is not another one's to answer for.
      id = await room(boss, [other], "auto");
      line.up = false;
      await say(boss, id, "E agora?");
      line.up = true;
      await putAside(boss, other);
      await expect(views(boss, id)).resolves.toMatchObject([
        { attemptUnavailable: true, picked: "auto", status: "failed" },
      ]);
      await expect(again(boss, id)).rejects.toThrow(GONE);
    });

    it("chooses again only among the agents whoever wrote sees, and says nothing of the others", async () => {
      const boss = await pageOf(owner);
      const [hidden, held, other] = [
        await make(boss),
        await make(boss),
        await make(boss),
      ];
      const id = await room(boss, [hidden, held, other], "auto");
      await narrowed([held, other], [id]);
      await unchosen(await pageOf(narrow), id);
      await narrowed([other], [id]);
      let page = await pageOf(narrow);
      const { choices } = line;
      await again(page, id);
      expect(line.choices).toBe(choices);
      await expect(said(id)).resolves.toMatchObject(spokenBy(other));

      // None they see is left, though the channel has them: the same as with none.
      await narrowed([held, other], [id]);
      await unchosen(await pageOf(narrow), id);
      await narrowed([], [id]);
      page = await pageOf(narrow);
      const { calls } = line;
      const [last] = await views(page, id);
      expect(last).toMatchObject({ agentId: "", attemptUnavailable: true });
      expect(JSON.stringify(await views(page, id))).not.toContain(hidden.id);
      await expect(again(page, id)).rejects.toThrow(GONE);
      await settle();
      expect(line.calls).toBe(calls);
      await expect(replies(id)).resolves.toHaveLength(3);
    });

    it("has nothing to try again while none is left, until there is one", async () => {
      const boss = await pageOf(owner);
      const agents = [await make(boss), await make(boss)];
      const [first, second] = agents;
      const id = await room(boss, agents, "auto");
      await unchosen(boss, id);
      await putAside(boss, ...agents);
      await expect(views(boss, id)).resolves.toMatchObject([
        { attemptUnavailable: true, picked: "choosing", status: "failed" },
      ]);
      await expect(again(boss, id)).rejects.toThrow(GONE);
      await boss.call("archiveAgent", { archived: false, id: second?.id });
      const [last] = await views(boss, id);
      expect(last).not.toHaveProperty("attemptUnavailable");
      await again(boss, id);
      await expect(replies(id)).resolves.toMatchObject([
        { agent_id: first?.id, picked: "choosing", status: "failed" },
        { agent_id: second?.id, picked: "auto", status: "done" },
      ]);
    });

    // A new channel once that changed, with the agent chosen there about to answer.
    const whileAnswering = async (
      boss: Page,
      agents: Agent[],
      change: (id: string) => Promise<unknown>
    ): Promise<string> => {
      const id = await room(boss, agents, "auto");
      Object.assign(line, { asked: "", slow: true });
      await boss.call("sendMessage", { conversationId: id, text: "Pode?" });
      await waitFor("the answer", () => line.asked !== "");
      await change(id);
      line.slow = false;
      await settle();
      return id;
    };

    it("tells whoever wrote when the agent chosen goes before it answers, and chooses again when asked", async () => {
      const boss = await pageOf(owner);
      const agents = [await make(boss), await make(boss), await make(boss)];
      const [chosen, other, third] = agents;
      const ended = {
        picked: "choosing",
        reason: "interrupted",
        status: "failed",
      };
      const changes = [
        async (id: string) =>
          await boss.call("setChannelMembers", {
            agentIds: [other?.id, third?.id],
            id,
          }),
        async () => {
          await boss.call("archiveAgent", { archived: true, id: chosen?.id });
          // Nothing waits for an answer nobody will read.
          await waitFor("the end of its call", () => line.cut);
        },
      ];
      for (const change of changes) {
        line.choice = pick(chosen ?? null);
        const { choices } = line;
        const id = await whileAnswering(boss, agents, change);
        // Nobody else hears of it, and nothing more is spent until they ask.
        expect(line.choices).toBe(choices + 1);
        await expect(said(id)).resolves.toStrictEqual([]);
        await expect(views(await pageOf(admin), id)).resolves.toStrictEqual([]);
        await expect(replies(id)).resolves.toMatchObject([
          { ...ended, picked_why: null },
        ]);
        const [last] = await views(boss, id);
        expect(last).toMatchObject(ended);
        expect(last).not.toHaveProperty("attemptUnavailable");
        line.choice = pick(third ?? null);
        await again(boss, id);
        expect(line.chose).not.toContain(chosen?.handle);
        await expect(said(id)).resolves.toMatchObject([
          { author_id: third?.id, picked: "auto" },
        ]);
      }
    });

    it("tells them whatever ended the call of one that went, and nobody when the channel's choice changed", async () => {
      const boss = await pageOf(owner);
      const agents = [await make(boss), await make(boss)];
      const [chosen, other] = agents;
      const ended = {
        picked: "choosing",
        reason: "interrupted",
        status: "failed",
      };
      line.choice = pick(chosen ?? null);
      let id = await whileAnswering(boss, agents, async (channel) => {
        await boss.call("setChannelMembers", {
          agentIds: [other?.id],
          id: channel,
        });
        line.up = false;
      });
      line.up = true;
      let [last] = await views(boss, id);
      expect(last).toMatchObject(ended);
      expect(last).not.toHaveProperty("attemptUnavailable");

      // Gone only for whoever wrote.
      id = await room(boss, agents, "auto");
      await narrowed(agents, [id]);
      Object.assign(line, { asked: "", slow: true });
      let page = await pageOf(narrow);
      await page.call("sendMessage", { conversationId: id, text: "Pode?" });
      await waitFor("the answer", () => line.asked !== "");
      await narrowed(agents.slice(1), [id]);
      line.slow = false;
      await settle();
      page = await pageOf(narrow);
      [last] = await views(page, id);
      expect(last).toMatchObject({ ...ended, agentId: "" });
      expect(last).not.toHaveProperty("attemptUnavailable");
      await again(page, id);
      await expect(said(id)).resolves.toMatchObject([
        { author_id: other?.id, picked: "auto" },
      ]);

      // Still there to be chosen: it was stopped, and nothing failed.
      id = await whileAnswering(boss, agents, async (channel) => {
        await boss.call("setChannelAnswers", {
          answers: "mention",
          id: channel,
        });
      });
      await expect(replies(id)).resolves.toMatchObject([
        { picked: "auto", reason: "revoked", status: "refused" },
      ]);
    });

    it("tells them too when no other is left, and leaves what already answered as it was", async () => {
      const boss = await pageOf(owner);
      const [only, begun, lead] = [
        await make(boss),
        await make(boss),
        await make(boss),
      ];
      let id = await whileAnswering(boss, [only], async () => {
        await putAside(boss, only);
      });
      await expect(views(boss, id)).resolves.toMatchObject([
        { attemptUnavailable: true, picked: "choosing", reason: "interrupted" },
      ]);

      // Part of its answer is in the channel: no other agent goes on from there.
      id = await room(boss, [begun, lead], "auto");
      line.choice = pick(begun);
      await say(boss, id, "Conta tudo?");
      await sql.query(
        "UPDATE agent_replies SET truncated = true WHERE conversation_id = $1",
        [id]
      );
      const [cut] = await views(boss, id);
      Object.assign(line, { asked: "", slow: true });
      await boss.call("continueAgentReply", { id: cut?.id });
      await waitFor("the rest", () => line.asked !== "");
      await putAside(boss, begun);
      line.slow = false;
      await settle();
      await expect(replies(id)).resolves.toMatchObject([
        { picked: "auto", status: "done" },
        { picked: "auto", reason: "revoked", status: "refused" },
      ]);

      // Nor does anyone hear of a lead that went.
      id = await room(boss, [lead]);
      Object.assign(line, { asked: "", slow: true });
      await boss.call("sendMessage", { conversationId: id, text: "Pode?" });
      await waitFor("the lead", () => line.asked !== "");
      await putAside(boss, lead);
      line.slow = false;
      await settle();
      await expect(views(boss, id)).resolves.toStrictEqual([]);
    });

    it("lets whoever wrote choose again, though what ended the first one couldn't be written at once", async () => {
      const boss = await pageOf(owner);
      // The reply held the first of them while the AI chose the second.
      const [held, chosen] = [await make(boss), await make(boss)];
      const id = await room(boss, [held, chosen], "auto");
      await narrowed([held, chosen], [id]);
      Object.assign(line, { asked: "", choice: pick(chosen), slow: true });
      let page = await pageOf(narrow);
      await page.call("sendMessage", { conversationId: id, text: "Pode?" });
      await waitFor("the answer", () => line.asked !== "");
      await narrowed([held], [id]);
      // A sequence keeps its count when what used it is undone: only the first try fails.
      await sql.query(`
        CREATE SEQUENCE ends;
        CREATE FUNCTION fail_end() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
          BEGIN IF nextval('public.ends') = 1 THEN RAISE EXCEPTION 'disk full'; END IF; RETURN NEW; END $$;
        CREATE TRIGGER fail_end BEFORE UPDATE ON agent_replies
          FOR EACH ROW WHEN (NEW.status IN ('failed', 'refused')) EXECUTE FUNCTION fail_end();
      `);
      try {
        line.slow = false;
        await settle();
        const { rows } = await sql.query("SELECT last_value FROM ends");
        expect(rows).toStrictEqual([{ last_value: "2" }]);
      } finally {
        await sql.query(
          "DROP TRIGGER fail_end ON agent_replies; DROP FUNCTION fail_end(); DROP SEQUENCE ends"
        );
      }
      page = await pageOf(narrow);
      const [last] = await views(page, id);
      expect(last).toMatchObject({
        picked: "choosing",
        reason: "interrupted",
        status: "failed",
      });
      expect(last).not.toHaveProperty("attemptUnavailable");
      await again(page, id);
      await expect(said(id)).resolves.toMatchObject([
        { author_id: held.id, picked: "auto" },
      ]);
    });

    it("ends at once what an agent taken out of the channel was answering there, and nothing else", async () => {
      const busy = await serve(6);
      try {
        const boss = await pageOf(owner, busy.at);
        const caio = await pageOf(admin, busy.at);
        const [gone, stays] = [await make(boss), await make(boss)];
        const id = await room(boss, [stays, gone], "auto");
        const other = await room(boss, [gone], "auto");
        const before = line.calls;
        Object.assign(line, { asked: "", choice: pick(gone), slow: true });
        await boss.call("sendMessage", { conversationId: id, text: "Pode?" });
        await waitFor("the answer", () => line.asked !== "");
        // An @ calls an agent from outside the channel too.
        for (const [conversationId, text] of [
          [id, `@${gone.handle} e o frete?`],
          [id, `@${stays.handle} e o troco?`],
          [other, `@${gone.handle} e ali?`],
        ]) {
          await caio.call("sendMessage", { conversationId, text });
        }
        await waitFor("what was asked", () => line.calls === before + 5);
        const members = async (...agents: Agent[]): Promise<void> => {
          await boss.call("setChannelMembers", {
            agentIds: agents.map((a) => a.id),
            id,
          });
        };
        const heard = boss.events().length;
        await members(stays);
        // Before the AI says anything, and nobody waits for what it says.
        await waitFor("the end of its call", () => line.cut);
        const [first, ...rest] = await replies(id);
        expect(first).toMatchObject({
          picked: "choosing",
          picked_why: null,
          reason: "interrupted",
          status: "failed",
        });
        for (const reply of [...rest, ...(await replies(other))]) {
          expect(reply).toMatchObject({ picked: null, status: "running" });
        }
        await waitFor("the news", () =>
          boss
            .events()
            .slice(heard)
            .some((e) => e.type === "agent_replies")
        );
        const [last] = await views(boss, id);
        expect(last).toMatchObject({ picked: "choosing", status: "failed" });
        expect(last).not.toHaveProperty("attemptUnavailable");
        // Back in the channel, it doesn't pick up what was ended.
        await members(stays, gone);
        line.slow = false;
        await busy.served.replies.idle();
        const spoke = await said(id);
        expect(spoke.map((m) => m.picked)).toStrictEqual([null, null]);
        expect(spoke.map((m) => m.author_id).toSorted()).toStrictEqual(
          [gone.id, stays.id].toSorted()
        );
        await expect(said(other)).resolves.toMatchObject([
          { author_id: gone.id, picked: null },
        ]);
        await boss.call("retryAgentReply", { id: last?.id });
        await busy.served.replies.idle();
        await expect(said(id)).resolves.toHaveLength(3);
      } finally {
        line.slow = false;
        await busy.served.stop();
        busy.server.closeAllConnections();
        busy.server.close();
      }
    });

    it("ends without a word a lead's reading, or the rest of an answer, once that agent is out of the channel", async () => {
      const boss = await pageOf(owner);
      const [begun, lead] = [await make(boss), await make(boss)];
      const revoked = { reason: "revoked", status: "refused" };
      const out = async (id: string): Promise<void> => {
        await boss.call("setChannelMembers", { agentIds: [], id });
        await waitFor("the end of its call", () => line.cut);
      };

      // What it is reading, and what waits for it to read.
      let id = await room(boss, [lead]);
      Object.assign(line, { asked: "", slow: true });
      for (const text of ["com o serviço", "na fila"]) {
        await boss.call("sendMessage", { conversationId: id, text });
      }
      await waitFor("the lead", () => line.asked !== "");
      await out(id);
      await expect(replies(id)).resolves.toMatchObject([revoked, revoked]);
      await expect(views(boss, id)).resolves.toStrictEqual([]);
      line.slow = false;
      await settle();

      // Part of its answer is in the channel: no other agent goes on from there.
      id = await room(boss, [begun], "auto");
      await say(boss, id, "Conta tudo?");
      await sql.query(
        "UPDATE agent_replies SET truncated = true WHERE conversation_id = $1",
        [id]
      );
      const [cut] = await views(boss, id);
      Object.assign(line, { asked: "", slow: true });
      await boss.call("continueAgentReply", { id: cut?.id });
      await waitFor("the rest", () => line.asked !== "");
      await out(id);
      await expect(replies(id)).resolves.toMatchObject([
        { picked: "auto", status: "done" },
        { ...revoked, picked: "auto" },
      ]);
      line.slow = false;
      await settle();
      await expect(said(id)).resolves.toHaveLength(1);
    });

    it("ends at once, too, the run of a routine, and what a channel's only agent was answering", async () => {
      const boss = await pageOf(owner);
      const agents = [await make(boss), await make(boss)];
      const [gone, stays] = agents;
      const revoked = { reason: "revoked", status: "refused" };
      const id = await room(boss, agents, null);
      // Each is doing a routine of the owner's there.
      for (const agent of agents) {
        const [routine, run] = [`do ${agent.id}`, `run ${agent.id}`];
        await sql.query(
          "INSERT INTO routines (id, name, agent_id, conversation_id, owner, prompt, days, time, enabled, created_at) VALUES ($1, 'Ronda', $2, $3, $4, 'Olhe.', '[1]', '08:00', false, 1)",
          [routine, agent.id, id, owner.id]
        );
        await sql.query(
          "INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at) VALUES ($1, $2, 'routine', $3, 'Olhe.', 1)",
          [run, id, routine]
        );
        await sql.query(
          "INSERT INTO agent_replies (id, agent_id, conversation_id, request_id, requested_by, status, created_at) VALUES ($1, $2, $3, $4, $5, 'running', 1)",
          [`of ${run}`, agent.id, id, run, owner.id]
        );
      }
      await boss.call("setChannelMembers", { agentIds: [stays?.id], id });
      const runs = await replies(id);
      expect(runs.find((r) => r.agent_id === gone?.id)).toMatchObject(revoked);
      expect(runs.find((r) => r.agent_id === stays?.id)).toMatchObject({
        reason: null,
        status: "running",
      });
      await sql.query("DELETE FROM conversations WHERE id = $1", [id]);

      await alone(true);
      try {
        const own = await room(boss, agents.slice(0, 1), null);
        Object.assign(line, { asked: "", slow: true });
        await boss.call("sendMessage", { conversationId: own, text: "Oi" });
        await waitFor("the answer", () => line.asked !== "");
        await boss.call("setChannelMembers", { agentIds: [], id: own });
        await waitFor("the end of its call", () => line.cut);
        await expect(replies(own)).resolves.toMatchObject([
          { ...revoked, picked: null },
        ]);
        line.slow = false;
        await settle();
        await expect(said(own)).resolves.toStrictEqual([]);
      } finally {
        await alone(false);
      }
    });

    // Something in the database waits for what the test holds.
    const stuck = async (): Promise<void> => {
      await waitFor(
        "something waiting",
        async () => {
          const { rowCount } = await sql.query(
            "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"
          );
          return (rowCount ?? 0) > 0;
        },
        // Less than a test may take, so what it holds is let go even when nothing waits.
        3000
      );
    };
    // With that change made and not yet committed, until something waits for it.
    const during = async <T>(
      change: string,
      values: unknown[],
      meanwhile: () => Promise<T>
    ): Promise<T> => {
      const hold = await sql.connect();
      try {
        await hold.query("BEGIN");
        await hold.query(change, values);
        const done = meanwhile();
        await stuck();
        await hold.query("COMMIT");
        return await done;
      } finally {
        hold.release(true);
      }
    };

    it("asks no agent again when another was chosen between reading the reply and holding it", async () => {
      const boss = await pageOf(owner);
      const [held, chosen] = [await make(boss), await make(boss)];
      const id = await room(boss, [held, chosen], "auto");
      await unchosen(boss, id);
      const [last] = await views(boss, id);
      const { calls } = line;
      const told = await during(
        "UPDATE agent_replies SET agent_id = $2, picked = 'auto' WHERE id = $1",
        [last?.id, chosen.id],
        async () =>
          await refusal(boss.call("retryAgentReply", { id: last?.id }))
      );
      expect(told).toBe(L("server.postgresAgents.invalid"));
      await settle();
      expect(line.calls).toBe(calls);
      await expect(replies(id)).resolves.toMatchObject([
        { agent_id: chosen.id, picked: "auto", status: "failed" },
      ]);
    });

    it("asks again, from the start, one of the agents left", async () => {
      const boss = await pageOf(owner);
      const [held, other, third] = [
        await make(boss),
        await make(boss),
        await make(boss),
      ];
      const id = await room(boss, [held, other, third], "auto");
      await unchosen(boss, id);
      await putAside(boss, held);
      // The only place is taken: the new attempt waits, as it was written.
      Object.assign(line, { asked: "", choice: pick(third), slow: true });
      const elsewhere = await room(boss, [third], null);
      const caio = await pageOf(admin);
      await caio.call("sendMessage", {
        conversationId: elsewhere,
        text: `@${third.handle} oi`,
      });
      await waitFor("the answer", () => line.asked !== "");
      const [last] = await views(boss, id);
      await boss.call("retryAgentReply", { id: last?.id });
      await expect(replies(id)).resolves.toMatchObject([
        { agent_id: held.id, status: "failed" },
        { agent_id: other.id, picked: "choosing", status: "pending" },
      ]);
      line.slow = false;
      await settle();
      await expect(said(id)).resolves.toMatchObject(spokenBy(third));
    });

    it("tells nobody that the choice failed when the one chosen had nothing to add", async () => {
      const boss = await pageOf(owner);
      const agents = [await make(boss), await make(boss)];
      const [chosen] = agents;
      const id = await room(boss, agents, "auto");
      await narrowed(agents, [id]);
      Object.assign(line, {
        asked: "",
        choice: pick(chosen ?? null),
        say: QUIET,
        slow: true,
      });
      let page = await pageOf(narrow);
      await page.call("sendMessage", { conversationId: id, text: "Bom dia" });
      await waitFor("the answer", () => line.asked !== "");
      // Whoever wrote doesn't see it any more, but it had ended well.
      await narrowed(agents.slice(1), [id]);
      line.slow = false;
      await settle();
      await expect(replies(id)).resolves.toMatchObject([
        { agent_id: chosen?.id, picked: "auto", reason: null, status: "done" },
      ]);
      page = await pageOf(narrow);
      await expect(views(page, id)).resolves.toStrictEqual([]);
    });

    it("waits for a change of the channel's agents under way before it gives one the message", async () => {
      const boss = await pageOf(owner);
      const agents = [await make(boss), await make(boss), await make(boss)];
      const [first, leaves, third] = agents;
      const id = await room(boss, agents, "auto");
      const { choices } = line;
      Object.assign(line, {
        choice: pick(leaves ?? null),
        held: true,
        next: pick(third ?? null),
      });
      await boss.call("sendMessage", { conversationId: id, text: "Pode?" });
      await waitFor("the question", () => line.choices > choices);
      await during(
        "UPDATE conversations SET agent_ids = $2 WHERE id = $1",
        [id, [first?.id, third?.id]],
        async () => {
          line.held = false;
          await Promise.resolve();
        }
      );
      await settle();
      // The one named was gone by then: it chose again.
      expect(line.choices).toBe(choices + 2);
      await expect(said(id)).resolves.toMatchObject([
        { author_id: third?.id, picked: "auto" },
      ]);
    });

    it("leaves out an agent in test, and calls nobody when the AI names it", async () => {
      const boss = await pageOf(owner);
      const [first, second, testing] = [
        await make(boss),
        await make(boss),
        await make(boss),
      ];
      const id = await room(boss, [first, testing, second], "auto");
      // No page puts one there: an agent goes back to test only in a copy brought from elsewhere.
      await sql.query("UPDATE agents SET testing = true WHERE id = $1", [
        testing.id,
      ]);
      line.choice = pick(second);
      await say(boss, id, "Alguém ajuda?");
      expect(line.chose).toContain(first.handle);
      expect(line.chose).not.toContain(testing.handle);
      await expect(said(id)).resolves.toMatchObject([{ author_id: second.id }]);
      line.choice = pick(testing);
      await say(boss, id, "E agora?");
      await expect(said(id)).resolves.toHaveLength(1);
      await expect(replies(id)).resolves.toMatchObject([
        {},
        { picked: "choosing", reason: "incomplete", status: "failed" },
      ]);
    });

    it("chooses with the words as they are, when they change before the question goes", async () => {
      const boss = await pageOf(owner);
      const [first, second] = [await make(boss), await make(boss)];
      const id = await room(boss, [first, second], "auto");
      const { choices, turns } = line;
      Object.assign(line, { busy: true, choice: pick(second) });
      await boss.call("sendMessage", {
        conversationId: id,
        text: "Quanto vendeu a loja?",
      });
      await waitFor("its turn", () => line.turns > turns);
      await boss.call("editMessage", {
        messageId: await messageOf(id, "Quanto vendeu a loja?"),
        text: "Que horas abre?",
      });
      line.busy = false;
      await settle();
      // What was to go first never did.
      expect(line.choices).toBe(choices + 1);
      expect(line.chose).toContain("Que horas abre?");
      expect(line.chose).not.toContain("Quanto vendeu a loja?");
      await expect(said(id)).resolves.toMatchObject([
        { author_id: second.id, picked: "auto", text: "Tudo certo." },
      ]);
    });

    it("takes the reason away with the question, for everyone, and leaves the others", async () => {
      const boss = await pageOf(owner);
      const other = await pageOf(member);
      const [first, second] = [await make(boss), await make(boss)];
      const id = await room(boss, [first, second], "auto");
      line.choice = pick(second, "cuida da demissão do Rui");
      await say(other, id, "O Rui vai ser demitido?");
      line.choice = pick(second, "cuida das férias");
      await say(other, id, "Quando são as férias?");
      const kept = async () => {
        const { rows } = await sql.query<{ why: string | null }>(
          "SELECT picked_why AS why FROM agent_replies WHERE conversation_id = $1 ORDER BY created_at, id",
          [id]
        );
        const beside = await said(id);
        return [rows.map((r) => r.why), beside.map((m) => m.picked_why)];
      };
      const both = ["cuida da demissão do Rui", "cuida das férias"];
      await expect(kept()).resolves.toStrictEqual([both, both]);
      const question = await messageOf(id, "O Rui vai ser demitido?");
      // Other words for the same question keep it, as they keep the answer.
      await other.call("editMessage", {
        messageId: question,
        text: "O Rui vai sair?",
      });
      await expect(kept()).resolves.toStrictEqual([both, both]);

      await other.call("deleteMessage", { messageId: question });
      await settle();
      const left = [null, "cuida das férias"];
      await expect(kept()).resolves.toStrictEqual([left, left]);
      // The open pages hear of the answer as it is now, and a new one reads it so.
      for (const page of [boss, other]) {
        await waitFor("the answer", () => changed(page).length === 1);
        const [answer] = changed(page);
        expect(answer).toMatchObject({ picked: "auto", text: "Tudo certo." });
        expect(answer).not.toHaveProperty("pickedWhy");
      }
      const later = await pageOf(admin);
      expect(
        JSON.stringify(await later.call<Snapshot>("snapshot"))
      ).not.toContain("demissão do Rui");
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

    it("tells the open pages of whoever reads the channel that its agent was deleted", async () => {
      const boss = await pageOf(owner);
      const other = await pageOf(member);
      const [lead, stays] = [await make(boss), await make(boss)];
      const led = await room(boss, [lead, stays]);
      const chosen = await room(boss, [stays, lead], "auto");
      const apart = await room(boss, [stays]);
      const unread = await room(boss, [lead]);
      // Enzo reads the first two, and never saw the agent that goes.
      await narrowed([stays], [led, chosen]);
      const enzo = await pageOf(narrow);
      await putAside(boss, lead);
      await settle();
      const from = new Map(
        [boss, other, enzo].map((page) => [page, page.events().length])
      );
      const since = (page: Page, id: string): Conversation[] =>
        page
          .events()
          .slice(from.get(page))
          .flatMap((e) =>
            e.type === "conversation" && e.conversation.id === id
              ? [e.conversation]
              : []
          );

      await boss.call("deleteAgent", { id: lead.id });
      for (const page of [boss, other]) {
        await waitFor("the channels without the agent", () =>
          [led, chosen, unread].every((id) => since(page, id).length > 0)
        );
        // As a page opened now reads them.
        for (const id of [led, chosen]) {
          expect(since(page, id)).toStrictEqual([await as(page, id)]);
        }
        expect(since(page, led)).toMatchObject([
          { answers: "mention", members: [stays.id] },
        ]);
        expect(since(page, led)[0]).not.toHaveProperty("lead");
        expect(since(page, chosen)).toMatchObject([
          { answers: "auto", members: [stays.id] },
        ]);
        expect(since(page, apart)).toStrictEqual([]);
      }
      // Enzo hears that no agent leads there any more, and not that one they never saw left the other.
      await waitFor("the channel without a lead", () =>
        since(enzo, led).some((c) => c.answers === "mention")
      );
      await say(boss, chosen, "@bia chegou?");
      await waitFor("a later message", () =>
        enzo
          .events()
          .some(
            (e) => e.type === "message" && e.message.text === "@bia chegou?"
          )
      );
      expect(since(enzo, led)).toStrictEqual([await as(enzo, led)]);
      const heard = enzo.events().slice(from.get(enzo));
      const message = heard.findIndex((e) => e.type === "message");
      expect(
        heard
          .slice(0, message)
          .flatMap((e) => (e.type === "conversation" ? e.conversation.id : []))
      ).toStrictEqual([led]);
      expect(since(enzo, unread)).toStrictEqual([]);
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
      const id = await room(boss, [lead], null);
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
      await expect(choose(boss, lead.id, "any")).resolves.not.toBe("ok");
      await expect(choose(await pageOf(member), lead.id)).resolves.toBe(
        L("core.people.onlyWhoeverCreatedTheChannel")
      );
      await expect(
        choose(await pageOf(member), undefined, "auto")
      ).resolves.toBe(L("core.people.onlyWhoeverCreatedTheChannel"));
      // Not one its creator doesn't see, nor in a conversation of two.
      const enzo = await pageOf(narrow);
      const theirs = await enzo.call<string>("createChannel", { name: "dele" });
      await boss.call("setChannelMembers", { agentIds: [lead.id], id: theirs });
      await expect(choose(enzo, lead.id, "lead", theirs)).resolves.toBe(which);
      const pair = await boss.call<string>("openPair", { personId: member.id });
      const dm = await boss.call<string>("openDm", { agentId: lead.id });
      for (const other of [pair, dm, "nowhere"]) {
        for (const answers of ["mention", "auto"]) {
          await expect(
            choose(boss, undefined, answers, other)
          ).resolves.not.toBe("ok");
        }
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
