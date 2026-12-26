// What an agent keeps of a conversation on PostgreSQL (docs/postgres-agent-memories.md), through signed-in pages: only
// what whoever asked approved, word for word, used where it was born and while everyone who reads there could read it.
// Nobody else is told it: not another conversation, not an administrator of someone's DM, not who came into a closed
// channel later or left it. It goes with the message it came from, its agent and its person. The AI service is the
// test's own: nothing reaches the network. Real PostgreSQL in Docker: only with POSTGRES_PROOF=1.

/* oxlint-disable no-await-in-loop -- one installation is shared: its steps go in order */
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { PostgresAdministration } from "../src/core/postgres/administration";
import { openAiService } from "../src/core/postgres/openai-responses";
import type { Transport } from "../src/core/postgres/openai-responses";
import { serveChannels } from "../src/server/postgres-channels";
import { PostgresChatPages } from "../src/server/postgres-chat";
import { serveMessageEdits } from "../src/server/postgres-message-edits";
import { serveTeamHistory } from "../src/server/postgres-team-history";
import { MEMBER_DEFAULTS } from "../src/shared/administration";
import { AGENT_MEMORY_LIMITS } from "../src/shared/agent-memories";
import type {
  AgentMemoryList,
  AgentMemoryView,
} from "../src/shared/agent-memories";
import type { AgentReplyView } from "../src/shared/agents";
import { L } from "../src/shared/lang";
import type { ToolProposalView } from "../src/shared/tool-approvals";
import type { ActivityEntry, Agent, Person } from "../src/shared/types";
import { openPage } from "./helpers/postgres-page";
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
const someone = (id: string, name: string, role: Person["role"]): Person => ({
  about: "",
  id,
  name,
  role,
});
const owner = someone(FIXTURE.owner, "Ana", "owner");
const member = someone(FIXTURE.member, "Bia", "member");
const other = someone("person-other", "Caio", "member");
const admin = someone("person-admin", "Davi", "admin");
const leaver = someone("person-leaver", "Eva", "member");
const PEOPLE = new Map(
  [owner, member, other, admin, leaver].map((p) => [p.id, p])
);

// What the agent proposes to keep, and what goes with it to the service.
const NOTE = "Bia decided that invoices leave on the 5th";
const KEPT = "Notes you kept from this conversation before";

interface Asked {
  input: { content: unknown }[];
  instructions: string;
  tools?: { description: string; name: string }[];
}

// The Android app's core, by what is used of it here: its sources are checked with the app's own compiler options.
interface PhoneLine {
  call: (method: string, params?: object) => Promise<unknown>;
  incoming: (hear: () => void) => () => void;
}
interface PhoneShelf {
  failed: boolean;
  list: { memories: { text: string }[] } | null;
  load: () => Promise<void>;
}
interface PhoneCore {
  Link: new (
    origin: string,
    token: string,
    pin: null,
    opening: undefined,
    http: unknown
  ) => PhoneLine;
  MemoryShelf: new (
    server: { request: PhoneLine["call"]; you: string },
    agentId: string | null
  ) => PhoneShelf;
  fetchHttp: unknown;
}
const phoneCore = async (): Promise<PhoneCore> =>
  await vi.importActual<PhoneCore>("../mobile/android/src/core/index");

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "ok";
}

function remembered(
  p: ToolProposalView | undefined
): Extract<ToolProposalView, { tool: "remember" }> {
  if (p?.tool !== "remember") {
    throw new Error("No memory was proposed");
  }
  return p;
}

const decide = async (
  page: Page,
  id: string,
  decision: "approved" | "refused" = "approved"
): Promise<string> =>
  await refusal(page.call("decideApproval", { decision, id }));

const kept = async (
  page: Page,
  agentId?: string
): Promise<AgentMemoryView[]> => {
  const { memories } = await page.call<AgentMemoryList>(
    "agentMemories",
    agentId === undefined ? {} : { agentId }
  );
  return memories;
};
const words = async (page: Page, agentId?: string): Promise<string[]> => {
  const memories = await kept(page, agentId);
  return memories.map((m) => m.text);
};

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "what an agent keeps of a conversation on PostgreSQL",
  () => {
    let alpha: ProofInstallation;
    let root = "";
    let sql: Pool;
    let serial = 0;
    const pools: Pool[] = [];
    const running: {
      http: Server;
      list: Page[];
      pages: PostgresChatPages;
    }[] = [];

    const stop = async (one: (typeof running)[number]): Promise<void> => {
      for (const page of one.list) {
        page.close();
      }
      await one.pages.stop();
      one.http.closeAllConnections();
      one.http.close();
    };

    // A server whose AI service proposes `note` to whoever says "keep", and answers anyone else. `during`: what
    // happens once, while the service holds a request.
    const server = async (note: () => string = () => NOTE) => {
      const pool = await startInstallation(alpha);
      pools.push(pool);
      const asked: Asked[] = [];
      const held: { during?: () => Promise<void> } = {};
      const transport: Transport = async (_url, { body }) => {
        // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own request
        const request = JSON.parse(body) as Asked;
        asked.push(request);
        const { during } = held;
        delete held.during;
        await during?.();
        const said = {
          content: [{ text: "Noted that", type: "output_text" }],
          type: "message",
        };
        const wants = JSON.stringify(request.input.at(-1)).includes("keep");
        const call = {
          arguments: JSON.stringify({ text: note() }),
          call_id: "call_1",
          id: "fc_1",
          name: "remember",
          status: "completed",
          type: "function_call",
        };
        return {
          json: async () =>
            await Promise.resolve({
              output: wants ? [said, call] : [said],
              status: "completed",
            }),
          status: 200,
        };
      };
      const service = openAiService({ TUCANO_OPENAI_API_KEY: KEY }, transport);
      if (service === undefined) {
        throw new Error("No such model");
      }
      const pages = new PostgresChatPages(pool, revocationsOf(alpha), {
        agents: { limits: { timeoutMs: 30_000 }, service },
        installation: { name: "Pomar" },
        log: () => {},
      });
      serveChannels(pages, pool);
      serveMessageEdits(pages, pool);
      serveTeamHistory(pages, pool);
      await pages.start();
      // The server's sign-in, in short: whom the header names, or a phone's cookie.
      const http = createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const who = PEOPLE.get(
          String(
            req.headers["x-person"] ??
              req.headers.cookie?.replace(/^tucano=/u, "")
          )
        );
        if (who === undefined || !pages.handles(url.pathname)) {
          res.writeHead(401).end();
          return;
        }
        pages.handle(req, res, url, who);
      });
      http.listen(0, "127.0.0.1");
      await once(http, "listening");
      // oxlint-disable-next-line no-unsafe-type-assertion -- it listens on a port, never on a pipe
      const { port } = http.address() as AddressInfo;
      const one = { http, list: [] as Page[], pages };
      running.push(one);
      const say = async (
        page: Page,
        conversationId: string,
        text: string
      ): Promise<AgentReplyView | undefined> => {
        await page.call("sendMessage", { conversationId, text });
        await pages.replies.idle();
        await pages.chat.idle();
        const [last] = await page.call<AgentReplyView[]>("agentReplies", {
          conversationId,
        });
        return last;
      };
      return {
        asked,
        chat: pages.chat,
        // The last request to the service, as text.
        last: (): string => JSON.stringify(asked.at(-1)),
        origin: `http://127.0.0.1:${port}`,
        page: async (who: Person): Promise<Page> => {
          const page = await openPage(`http://127.0.0.1:${port}`, {
            "x-person": who.id,
          });
          one.list.push(page);
          return page;
        },
        pool,
        say,
        // Their message, and the memory its answer proposed to them, approved.
        teach: async (
          page: Page,
          conversationId: string,
          text = "keep this"
        ): Promise<string> => {
          const reply = await say(page, conversationId, text);
          const { id } = remembered(reply?.proposal);
          await expect(decide(page, id)).resolves.toBe("ok");
          return id;
        },
        while: (during: () => Promise<void>): void => {
          held.during = during;
        },
      };
    };

    const agentOf = async (boss: Page): Promise<Agent> =>
      await boss.call<Agent>("createAgent", {
        handle: `keeper-${(serial += 1)}`,
        name: `Keeper ${serial}`,
      });
    // A channel only these people and whoever made it read.
    const closedChannel = async (
      page: Page,
      people: Person[]
    ): Promise<string> =>
      await page.call<string>("createChannel", {
        name: `closed-${(serial += 1)}`,
        people: people.map((p) => p.id),
      });
    const lastMessage = async (conversationId: string): Promise<string> => {
      const { rows } = await sql.query<{ id: string }>(
        "SELECT id FROM messages WHERE conversation_id = $1 AND author_kind = 'person' ORDER BY seq DESC LIMIT 1",
        [conversationId]
      );
      return rows[0]?.id ?? "";
    };
    const answers = async (conversationId: string): Promise<string[]> => {
      const { rows } = await sql.query<{ text: string }>(
        "SELECT text FROM messages WHERE conversation_id = $1 AND author_kind = 'agent' ORDER BY seq",
        [conversationId]
      );
      return rows.map((r) => r.text);
    };
    const statusOf = async (id: string): Promise<unknown> => {
      const { rows } = await sql.query<{ status: string }>(
        "SELECT status FROM tool_approvals WHERE id = $1",
        [id]
      );
      return rows[0]?.status;
    };
    // Whether the words are anywhere the database keeps a memory of this agent or its proposal.
    const written = async (agentId: string, text: string): Promise<boolean> => {
      const { rows } = await sql.query(
        `SELECT 1 FROM agent_memories WHERE agent_id = $1 AND body = $2
         UNION ALL SELECT 1 FROM tool_approvals WHERE agent_id = $1 AND args->>'text' = $2`,
        [agentId, text]
      );
      return rows.length > 0;
    };
    // What the card of a proposal still says.
    const cardOf = async (id: string): Promise<unknown> => {
      const { rows } = await sql.query<{ args: unknown }>(
        "SELECT args FROM tool_approvals WHERE id = $1",
        [id]
      );
      return rows[0]?.args;
    };

    beforeAll(async () => {
      root = path.join(mkdtempSync(path.join(tmpdir(), "pg-keep-")), "proof");
      mkdirSync(root);
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("An installation is needed");
      }
      alpha = first;
      sql = new Pool(connection(alpha, "admin"));
      sql.on("error", () => {});
      for (const p of [other, admin, leaver]) {
        await sql.query(
          "INSERT INTO people (id, name, role, created_at) VALUES ($1, $2, $3, 1)",
          [p.id, p.name, p.role]
        );
      }
    }, 300_000);

    afterEach(async () => {
      for (const one of running.splice(0)) {
        await stop(one);
      }
      await sql.query("DELETE FROM agent_memories");
      await sql.query("UPDATE member_permissions SET permissions = $1", [
        [...MEMBER_DEFAULTS],
      ]);
    }, 60_000);

    afterAll(async () => {
      for (const pool of [...pools, sql]) {
        await pool.end();
      }
      if (existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      discardRevocations(defaultRevocations(root));
    }, 120_000);

    it("keeps in a DM only what its person approved, and tells it there and to nobody else", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const page = await s.page(member);
      const agent = await agentOf(boss);
      const dm = await page.call<string>("openDm", { agentId: agent.id });
      const reply = await s.say(page, dm, "keep this");
      const card = remembered(reply?.proposal);
      expect(card).toMatchObject({ status: "pending", text: NOTE });
      // The answer goes on, with the note after it. The words are on the card alone.
      await expect(answers(dm)).resolves.toStrictEqual([
        `Noted that\n\n${L("shared.toolApprovals.memoryProposed")}`,
      ]);
      await expect(kept(page)).resolves.toStrictEqual([]);
      await s.say(page, dm, "and before I decide?");
      expect(s.last()).not.toContain(KEPT);
      expect(s.last()).not.toContain(NOTE);
      expect(s.asked.at(-1)?.instructions).toContain(
        "A note to remember: waiting for their decision"
      );

      await expect(decide(boss, card.id)).resolves.toBe(
        L("core.toolApprovals.notFound")
      );
      await expect(decide(page, card.id)).resolves.toBe("ok");
      await expect(kept(page)).resolves.toMatchObject([
        {
          agentId: agent.id,
          canEdit: true,
          conversationId: dm,
          id: card.id,
          keptBy: member.id,
          text: NOTE,
          used: true,
        },
      ]);
      await s.say(page, dm, "when do they leave?");
      // As reference material in a turn of the person's, never in the instructions.
      expect(JSON.stringify(s.asked.at(-1)?.input[0])).toContain(KEPT);
      expect(JSON.stringify(s.asked.at(-1)?.input[0])).toContain(NOTE);
      expect(s.asked.at(-1)?.instructions).not.toContain(NOTE);

      // The same agent, somewhere else or with someone else; and another agent with the same person.
      const theirs = await boss.call<string>("openDm", { agentId: agent.id });
      await s.say(boss, theirs, "what do you know?");
      expect(s.last()).not.toContain(NOTE);
      await s.say(page, FIXTURE.general, `@${agent.handle} what do you know?`);
      expect(s.last()).not.toContain(NOTE);
      const second = await agentOf(boss);
      const beside = await page.call<string>("openDm", { agentId: second.id });
      await s.say(page, beside, "what do you know?");
      expect(s.last()).not.toContain(NOTE);

      // Whoever manages agents neither reads it nor changes it: the DM is hers.
      const manager = await s.page(admin);
      for (const p of [boss, manager]) {
        await expect(words(p)).resolves.toStrictEqual([]);
        await expect(words(p, agent.id)).resolves.toStrictEqual([]);
        // Each starts in its turn: one that refuses while another is awaited has nobody to hear it.
        for (const change of [
          async () =>
            await p.call("editAgentMemory", { id: card.id, text: "Mine" }),
          async () => await p.call("removeAgentMemory", { id: card.id }),
        ]) {
          await expect(refusal(change())).resolves.toBe(
            L("core.agentMemories.notFound")
          );
        }
        expect(JSON.stringify(p.events())).not.toContain(NOTE);
      }
      // The team's history says who approved what of which agent, never its words.
      const told = await boss.call<ActivityEntry[]>("activity", {});
      expect(told).toContainEqual(
        expect.objectContaining({
          detail: { agent: agent.name, tool: "remember" },
          kind: "agent.proposal",
          personId: member.id,
        })
      );
      const { rows } = await sql.query("SELECT * FROM activity");
      expect(JSON.stringify([told, rows])).not.toContain("invoices");
    }, 90_000);

    it("is listed on the person's phone, of every agent and of one, through the app's own line", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const page = await s.page(member);
      const agent = await agentOf(boss);
      const dm = await page.call<string>("openDm", { agentId: agent.id });
      await s.teach(page, dm);
      const { Link, MemoryShelf, fetchHttp } = await phoneCore();
      const link = new Link(s.origin, member.id, null, undefined, fetchHttp);
      const hangUp = link.incoming(() => {});
      try {
        const phone = {
          request: link.call.bind(link),
          you: member.id,
        };
        for (const agentId of [null, agent.id]) {
          const shelf = new MemoryShelf(phone, agentId);
          await shelf.load();
          expect(shelf.failed).toBeFalsy();
          expect(shelf.list?.memories.map((m) => m.text)).toStrictEqual([NOTE]);
        }
        // An app from before sends nothing at all when no agent is chosen.
        await expect(link.call("agentMemories", {})).resolves.toMatchObject({
          memories: [{ text: NOTE }],
        });
      } finally {
        hangUp();
      }
    });

    it("lets its person change it and delete it for good, card included", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const page = await s.page(member);
      const agent = await agentOf(boss);
      const dm = await page.call<string>("openDm", { agentId: agent.id });
      const id = await s.teach(page, dm);
      for (const text of ["", " \n ", "\u200B"]) {
        await expect(
          refusal(page.call("editAgentMemory", { id, text }))
        ).resolves.toBe(L("core.postgresTasks.invalid"));
      }
      await page.call("editAgentMemory", {
        id,
        text: " They leave on the 7th ",
      });
      await expect(kept(page)).resolves.toMatchObject([
        { editedBy: member.id, text: "They leave on the 7th", used: true },
      ]);
      // The card doesn't go on saying what the memory no longer does.
      await expect(written(agent.id, NOTE)).resolves.toBeFalsy();
      await expect(cardOf(id)).resolves.toStrictEqual({});
      await s.say(page, dm, "when?");
      expect(s.last()).toContain("They leave on the 7th");
      expect(s.last()).not.toContain(NOTE);

      await page.call("removeAgentMemory", { id });
      const same = await s.teach(page, dm);
      await expect(cardOf(same)).resolves.toStrictEqual({ text: NOTE });
      await page.call("removeAgentMemory", { id: same });
      await expect(kept(page)).resolves.toStrictEqual([]);
      await expect(written(agent.id, NOTE)).resolves.toBeFalsy();
      const replies = await page.call<AgentReplyView[]>("agentReplies", {
        conversationId: dm,
      });
      expect(replies.filter((r) => r.proposal !== undefined)).toStrictEqual([]);
      await s.say(page, dm, "and now?");
      expect(s.last()).not.toContain(KEPT);
      await expect(
        refusal(page.call("removeAgentMemory", { id }))
      ).resolves.toBe(L("core.agentMemories.notFound"));
      // Her conversation is hers: the team's history has no change in it.
      const { rows } = await sql.query(
        "SELECT 1 FROM activity WHERE kind = 'agent.updated' AND target = $1",
        [agent.id]
      );
      expect(rows).toStrictEqual([]);
    }, 90_000);

    it("stops using it in a closed channel once someone comes in, until it is saved again for them", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const page = await s.page(member);
      const late = await s.page(leaver);
      const agent = await agentOf(boss);
      const place = await closedChannel(page, [other]);
      const call = `@${agent.handle}`;
      const id = await s.teach(page, place, `${call} keep this`);
      const reader = await s.page(other);
      await expect(kept(reader)).resolves.toMatchObject([
        { canEdit: false, text: NOTE, used: true },
      ]);
      await expect(
        refusal(reader.call("editAgentMemory", { id, text: "Mine" }))
      ).resolves.toBe(L("core.agentMemories.notYours"));
      await s.say(reader, place, `${call} when?`);
      expect(s.last()).toContain(NOTE);
      // Not in it: nothing, even for the owner of the installation.
      await expect(words(boss)).resolves.toStrictEqual([]);
      await expect(words(late)).resolves.toStrictEqual([]);

      await page.call("setChannelPeople", {
        id: place,
        people: [member.id, other.id, leaver.id],
      });
      await s.say(late, place, `${call} what did they decide?`);
      expect(s.last()).not.toContain(NOTE);
      await expect(words(late)).resolves.toStrictEqual([]);
      await expect(
        refusal(late.call("removeAgentMemory", { id }))
      ).resolves.toBe(L("core.agentMemories.notFound"));
      await expect(kept(page)).resolves.toMatchObject([
        { text: NOTE, used: false },
      ]);
      await s.say(page, place, `${call} and to me?`);
      expect(s.last()).not.toContain(NOTE);

      // Saved again, even as it was, it is for whoever reads the channel now.
      await page.call("editAgentMemory", { id, text: NOTE });
      await expect(kept(late)).resolves.toMatchObject([
        { canEdit: false, editedBy: member.id, text: NOTE, used: true },
      ]);
      await s.say(late, place, `${call} and now?`);
      expect(s.last()).toContain(NOTE);

      // Out of the channel, they are told nothing more of it; whoever stays still is. Back in, it is from before them.
      await page.call("setChannelPeople", {
        id: place,
        people: [member.id, other.id],
      });
      await expect(words(late)).resolves.toStrictEqual([]);
      await s.say(page, place, `${call} still?`);
      expect(s.last()).toContain(NOTE);
      await page.call("setChannelPeople", {
        id: place,
        people: [member.id, other.id, leaver.id],
      });
      await expect(words(late)).resolves.toStrictEqual([]);
      await s.say(page, place, `${call} with them back?`);
      expect(s.last()).not.toContain(NOTE);
    }, 90_000);

    it("goes with the message it came from, changed since or not, decided or not", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const page = await s.page(member);
      const agent = await agentOf(boss);
      const dm = await page.call<string>("openDm", { agentId: agent.id });
      const id = await s.teach(page, dm);
      const from = await lastMessage(dm);
      await page.call("editAgentMemory", { id, text: "Changed since" });
      await page.call("deleteMessage", { messageId: from });
      await expect(kept(page)).resolves.toStrictEqual([]);
      await expect(written(agent.id, "Changed since")).resolves.toBeFalsy();
      await s.teach(page, dm);
      await page.call("deleteMessage", { messageId: await lastMessage(dm) });
      await expect(written(agent.id, NOTE)).resolves.toBeFalsy();
      await s.say(page, dm, "what do you know?");
      expect(s.last()).not.toContain(KEPT);

      const pending = await s.say(page, dm, "keep it again");
      const card = remembered(pending?.proposal);
      await page.call("deleteMessage", { messageId: await lastMessage(dm) });
      await expect(decide(page, card.id)).resolves.not.toBe("ok");
      await expect(kept(page)).resolves.toStrictEqual([]);
      await expect(written(agent.id, NOTE)).resolves.toBeFalsy();
    }, 90_000);

    it("is for whoever read it when it changed, not for who had asked to come in first", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const page = await s.page(member);
      const late = await s.page(leaver);
      const agent = await agentOf(boss);
      const place = await closedChannel(page, [other]);
      const call = `@${agent.handle}`;
      const id = await s.teach(page, place, `${call} keep this`);
      const asked = Date.now() - 1000;
      await page.call("editAgentMemory", { id, text: "On the 7th" });
      await s.chat.setChannelPeople(
        member,
        { id: place, people: [member.id, other.id, leaver.id] },
        asked
      );
      await expect(words(late)).resolves.toStrictEqual([]);
      await expect(kept(page)).resolves.toMatchObject([
        { text: "On the 7th", used: false },
      ]);
      await s.say(late, place, `${call} what did they decide?`);
      expect(s.last()).not.toContain("On the 7th");
    }, 90_000);

    it("goes on for whoever read an open channel once it closes, and not for who comes in after", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const page = await s.page(member);
      const reader = await s.page(other);
      const late = await s.page(leaver);
      const agent = await agentOf(boss);
      const place = await page.call<string>("createChannel", {
        name: `open-${(serial += 1)}`,
      });
      const call = `@${agent.handle}`;
      await s.teach(page, place, `${call} keep this`);
      await expect(words(late)).resolves.toStrictEqual([NOTE]);
      const people = [member.id, other.id];
      await page.call("setChannelPeople", { id: place, people });
      await expect(words(late)).resolves.toStrictEqual([]);
      await expect(kept(reader)).resolves.toMatchObject([
        { text: NOTE, used: true },
      ]);
      await s.say(reader, place, `${call} when?`);
      expect(s.last()).toContain(NOTE);
      await page.call("setChannelPeople", {
        id: place,
        people: [...people, leaver.id],
      });
      await expect(words(late)).resolves.toStrictEqual([]);
      await s.say(reader, place, `${call} and with them?`);
      expect(s.last()).not.toContain(NOTE);
    }, 90_000);

    it("publishes no answer built with a memory that changed, went or lost a reader on the way", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const page = await s.page(member);
      const agent = await agentOf(boss);
      const place = await closedChannel(page, [other]);
      const call = `@${agent.handle}`;
      let id = await s.teach(page, place, `${call} keep this`);
      const before = await answers(place);
      const meanwhile: (() => Promise<unknown>)[] = [
        async () =>
          await page.call("editAgentMemory", { id, text: "On the 7th" }),
        async () =>
          await page.call("setChannelPeople", {
            id: place,
            people: [member.id, other.id, leaver.id],
          }),
        async () => await page.call("removeAgentMemory", { id }),
      ];
      for (const change of meanwhile) {
        s.while(async () => {
          await change();
        });
        const reply = await s.say(page, place, `${call} when?`);
        expect(s.last()).toContain(KEPT);
        expect(reply).toMatchObject({ status: "refused" });
        await expect(answers(place)).resolves.toStrictEqual(before);
        // For whoever reads the channel by now, so that the next one is used.
        const [left] = await kept(page);
        if (left !== undefined) {
          await page.call("editAgentMemory", { id, text: NOTE });
        }
      }
      await expect(kept(page)).resolves.toStrictEqual([]);

      // One that never went with the request ends nothing.
      id = await s.teach(page, place, `${call} keep it now`);
      const reply = await s.say(page, place, `${call} when?`);
      expect(reply).toMatchObject({ status: "done" });
    }, 90_000);

    it("keeps nothing refused, expired or without the right to call the agent, and one however many approve", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const page = await s.page(member);
      const agent = await agentOf(boss);
      const dm = await page.call<string>("openDm", { agentId: agent.id });
      const ask = async (): Promise<string> => {
        const reply = await s.say(page, dm, "keep this");
        return remembered(reply?.proposal).id;
      };
      const refused = await ask();
      await expect(decide(page, refused, "refused")).resolves.toBe("ok");
      await expect(decide(page, refused)).resolves.toBe(
        L("core.toolApprovals.decided")
      );
      const late = await ask();
      await sql.query(
        "UPDATE tool_approvals SET created_at = 1, expires_at = 2 WHERE id = $1",
        [late]
      );
      await decide(page, late);
      await expect(statusOf(late)).resolves.toBe("expired");
      const lost = await ask();
      await sql.query("UPDATE member_permissions SET permissions = $1", [
        ["post", "talk_to_agents"],
      ]);
      await decide(page, lost);
      await expect(statusOf(lost)).resolves.toBe("revoked");
      await expect(kept(page)).resolves.toStrictEqual([]);
      await sql.query("UPDATE member_permissions SET permissions = $1", [
        [...MEMBER_DEFAULTS],
      ]);

      const one = await ask();
      const again = await s.page(member);
      const all = await Promise.all(
        [page, again, page].map(async (p) => await decide(p, one))
      );
      expect(all.filter((r) => r === "ok")).toHaveLength(1);
      await expect(words(page)).resolves.toStrictEqual([NOTE]);
    }, 90_000);

    it("keeps no more than its limit with two approved at once, and sends only what fits, the newest first", async () => {
      let note = NOTE;
      const s = await server(() => note);
      const boss = await s.page(owner);
      const page = await s.page(member);
      const reader = await s.page(other);
      const agent = await agentOf(boss);
      const place = await closedChannel(page, [other]);
      const call = `@${agent.handle}`;
      const hers = await s.say(page, place, `${call} keep this`);
      const mine = remembered(hers?.proposal);
      note = "Caio decided the colors";
      const his = await s.say(reader, place, `${call} keep that`);
      const theirs = remembered(his?.proposal);
      const long = "x".repeat(AGENT_MEMORY_LIMITS.text - 10);
      await sql.query(
        `INSERT INTO agent_memories (id, agent_id, conversation_id, message_id, body, read_at, read_seq, kept_by, kept_at)
         SELECT 'full-' || n, $1, q.conversation_id, q.id, $4 || ' ' || n, q.at, q.seq, $5, n
           FROM messages q, generate_series(1, $3::int) n WHERE q.id = $2`,
        [
          agent.id,
          await lastMessage(place),
          AGENT_MEMORY_LIMITS.each - 1,
          long,
          member.id,
        ]
      );
      await Promise.all([decide(page, mine.id), decide(reader, theirs.id)]);
      const ended = [await statusOf(mine.id), await statusOf(theirs.id)];
      expect(new Set(ended)).toStrictEqual(new Set(["done", "failed"]));
      await expect(kept(page)).resolves.toHaveLength(AGENT_MEMORY_LIMITS.each);

      await s.say(page, place, `${call} what do you know?`);
      const sent = JSON.stringify(s.asked.at(-1)?.input[0]);
      const newest = ended[0] === "done" ? NOTE : "Caio decided the colors";
      expect(sent).toContain(newest);
      expect(sent).toContain(`${long} ${AGENT_MEMORY_LIMITS.each - 1}\\`);
      expect(sent).not.toContain(`${long} 1\\`);
      expect(sent.length).toBeLessThan(AGENT_MEMORY_LIMITS.context + 1000);
    }, 90_000);

    it("lets whoever manages agents change what is kept of a channel they read, and says so without its words", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const page = await s.page(member);
      const agent = await agentOf(boss);
      const id = await s.teach(
        page,
        FIXTURE.general,
        `@${agent.handle} keep this`
      );
      const said = await answers(FIXTURE.general);
      expect(said.at(-1)).toContain(
        L("shared.toolApprovals.memoryProposedInChannel")
      );
      expect(said.at(-1)).not.toContain(NOTE);
      await expect(kept(boss)).resolves.toMatchObject([
        { canEdit: true, text: NOTE },
      ]);
      await boss.call("editAgentMemory", { id, text: "On the 7th" });
      await expect(kept(page)).resolves.toMatchObject([
        { canEdit: true, editedBy: owner.id, text: "On the 7th" },
      ]);
      await boss.call("removeAgentMemory", { id });
      await expect(kept(page)).resolves.toStrictEqual([]);
      const told = await boss.call<ActivityEntry[]>("activity", {
        kind: "agent.updated",
      });
      expect(told.slice(0, 2)).toMatchObject([
        { kind: "agent.updated", personId: owner.id },
        { kind: "agent.updated", personId: owner.id },
      ]);
      const { rows } = await sql.query<{ detail: string }>(
        "SELECT detail FROM activity WHERE kind = 'agent.updated' AND target = $1",
        [agent.id]
      );
      expect(rows.map((r) => r.detail)).toStrictEqual([
        '{"fields":["memory"]}',
        '{"fields":["memory"]}',
      ]);
      expect(JSON.stringify(told)).not.toContain("7th");
    }, 90_000);

    it("goes with the agent, and with the person what was theirs", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const page = await s.page(leaver);
      const agent = await agentOf(boss);
      const dm = await page.call<string>("openDm", { agentId: agent.id });
      const hers = await s.teach(page, dm);
      const shared = await s.teach(
        page,
        FIXTURE.general,
        `@${agent.handle} keep this`
      );
      const staff = new PostgresAdministration(s.pool);
      await staff.removePerson(owner.id, leaver.id);
      // What was private goes at once, with its card. What the channel's agent keeps is the channel's.
      await expect(cardOf(hers)).resolves.toStrictEqual({});
      await expect(cardOf(shared)).resolves.toStrictEqual({ text: NOTE });
      await staff.purgePerson(owner.id, leaver.id);
      // The card they decided is gone too.
      const { rows } = await sql.query<{ id: string }>(
        "SELECT id FROM agent_memories"
      );
      expect(rows).toStrictEqual([{ id: shared }]);
      await expect(statusOf(shared)).resolves.toBeUndefined();
      await expect(kept(boss)).resolves.toMatchObject([
        { id: shared, text: NOTE },
      ]);

      const mine = await s.teach(
        boss,
        FIXTURE.general,
        `@${agent.handle} keep this`
      );
      await expect(cardOf(mine)).resolves.toStrictEqual({ text: NOTE });
      await boss.call("archiveAgent", { archived: true, id: agent.id });
      await boss.call("deleteAgent", { id: agent.id });
      await expect(written(agent.id, NOTE)).resolves.toBeFalsy();
      await expect(cardOf(mine)).resolves.toStrictEqual({});
      await expect(kept(boss)).resolves.toStrictEqual([]);
    }, 90_000);
  }
);
