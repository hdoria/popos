// An agent that reads a web page while it answers (docs/adr/0018-paginas-da-web.md), on a real queue and PostgreSQL.
// The provider and what opens the pages are the test's own: nothing leaves this computer.
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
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
import { PostgresAdministration } from "../src/core/postgres/administration";
import { agentChat } from "../src/core/postgres/agent-chat";
import { PostgresChannels } from "../src/core/postgres/channels";
import { threadMessages } from "../src/core/postgres/history";
import { PersonalMemories } from "../src/core/postgres/memories";
import { PostgresMessageEdits } from "../src/core/postgres/message-edits";
import { openingFor } from "../src/core/postgres/opening";
import { PostgresPeople } from "../src/core/postgres/people";
import { PostgresRoutines } from "../src/core/postgres/routines";
import { PostgresTeamHistory } from "../src/core/postgres/team-history";
import type { ReadPage } from "../src/core/postgres/web-use";
import { PostgresWiki } from "../src/core/postgres/wiki";
import { FILE_TOOL } from "../src/shared/agent-made-files";
import {
  cleanProof,
  defaultRevocations,
  discardRevocations,
  FIXTURE,
  loadProof,
  prepareProof,
  revocationsOf,
  startInstallation,
} from "./helpers/postgres-proof";
import type { ProofInstallation } from "./helpers/postgres-proof";

type Step = (request: ReplyRequest) => Promise<ReplyOutcome> | ReplyOutcome;

const { closed, owner } = FIXTURE;
const PLANS = "https://example.com/plans?for=teams";
const PRICES = "https://example.org/prices";
const SECRET = "The safe opens with 4417";

let asked = 0;
const calls =
  (...made: [name: string, args: Record<string, unknown>][]): Step =>
  () => ({
    calls: made.map(([name, args]) => ({
      arguments: JSON.stringify(args),
      name,
    })),
    continuation: {
      callIds: made.map(() => `call_${(asked += 1)}`),
      items: [],
    },
    cut: false,
    ok: true,
    text: "",
    tokens: 10,
  });
const open = (url: string): Step => calls(["web_read", { url }]);
// An answer with everything the last round came to, word for word.
const quote: Step = ({ reads }) => ({
  cut: false,
  ok: true,
  text: `It says ${
    reads
      ?.at(-1)
      ?.results.map((r) => r.output)
      .join(" ") ?? "nothing"
  }`,
  tokens: 1,
});
const says =
  (text: string): Step =>
  () => ({ cut: false, ok: true, text, tokens: 1 });
const failing: Step = () => ({ ok: false, reason: "unavailable" });

// What the provider does, with this done while it does it.
const during =
  (change: () => Promise<unknown>, step: Step): Step =>
  async (request) => {
    const outcome = await step(request);
    await change();
    return outcome;
  };

// What a round may look up or propose. It may make a file whatever it read (postgres-made-files.test.ts).
const tools = (request?: ReplyRequest): string[] =>
  (request?.tools ?? []).map((t) => t.name).filter((t) => t !== FILE_TOOL);

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "an agent that reads the web, on PostgreSQL",
  () => {
    let root = "";
    let alpha: ProofInstallation;
    let pool: Pool;
    let server: ReturnType<typeof agentChat> | undefined;
    let made = 0;

    beforeAll(async () => {
      root = mkdtempSync(path.join(tmpdir(), "pg-agent-web-"));
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("An installation is needed");
      }
      alpha = first;
      pool = await startInstallation(alpha);
      await new PostgresWiki(pool).save(owner, {
        body: SECRET,
        kind: "Project",
        title: "Safe",
      });
    }, 300_000);

    afterEach(async () => {
      await server?.replies.stop();
    });

    afterAll(async () => {
      await pool?.end();
      if (existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      if (root !== "") {
        discardRevocations(defaultRevocations(root));
      }
    }, 120_000);

    const joins = async (): Promise<string> => {
      const { code } = await new PostgresAdministration(pool).createInvite(
        owner,
        { role: "member" }
      );
      const joined = await new PostgresPeople(pool).join(
        code,
        `Reader ${(made += 1)}`
      );
      if ("error" in joined) {
        throw new Error(joined.error);
      }
      return joined.person.id;
    };

    // Someone, their DM with an agent that reads the wiki and the web, every request the provider got and every page asked for.
    const setup = async (
      steps: Step[],
      o: { read?: ReadPage; web?: boolean } = {}
    ) => {
      const sent: ReplyRequest[] = [];
      const opened: string[] = [];
      const service: AgentService = {
        model: "test",
        reply: async (request) => {
          sent.push(request);
          const step = steps.shift();
          if (step === undefined) {
            throw new Error("One call more than expected");
          }
          return await step(request);
        },
      };
      server = agentChat(pool, {
        readPage: async (url, reach, signal, who) => {
          opened.push(url);
          return o.read === undefined
            ? { text: `Ten a month at ${url}`, title: "Plans" }
            : await o.read(url, reach, signal, who);
        },
        revocations: revocationsOf(alpha),
        service,
      });
      const { agents, chat, replies } = server;
      await replies.start();
      const actor = await joins();
      const handle = `web-${(made += 1)}`;
      const agent = await agents.create(owner, {
        handle,
        name: handle,
        wiki: "read",
      });
      const turn = async (web: boolean): Promise<void> => {
        await agents.update(owner, agent.id, { web });
      };
      if (o.web !== false) {
        await turn(true);
      }
      const dm = await agents.openDm(actor, agent.id);
      const settle = async (): Promise<void> => {
        await replies.idle();
        await chat.idle();
      };
      const write = async (
        text: string,
        conversationId = dm.id,
        who = actor
      ): Promise<void> => {
        await chat.sendMessage({ id: who }, { conversationId, text });
      };
      // What the agent said last, with the pages under it, and how the reply ended.
      const last = async (conversationId = dm.id) => {
        const { rows: said } = await pool.query<{
          id: string;
          pages: string[] | null;
          text: string;
        }>(
          "SELECT id, text, web_pages AS pages FROM messages WHERE conversation_id = $1 AND author_kind = 'agent' AND author_id = $2 ORDER BY seq DESC LIMIT 1",
          [conversationId, agent.id]
        );
        const { rows: ended } = await pool.query<{
          id: string;
          reason: string | null;
          request: string;
          status: string;
        }>(
          "SELECT id, reason, status, request_id AS request FROM agent_replies WHERE agent_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1",
          [agent.id]
        );
        return { reply: ended[0], said: said[0] };
      };
      const ask = async (text: string, conversationId = dm.id) => {
        await write(text, conversationId);
        await settle();
        return await last(conversationId);
      };
      return {
        actor,
        agent,
        agents,
        ask,
        chat,
        dm,
        handle,
        last,
        // More of what the provider does, for what needs all this to be written.
        next: (more: Step[]): void => {
          steps.push(...more);
        },
        opened,
        replies,
        sent,
        settle,
        turn,
        write,
      };
    };

    const webOf = async (agentId: string): Promise<unknown> => {
      const { rows } = await pool.query<{ web: boolean }>(
        "SELECT web FROM agents WHERE id = $1",
        [agentId]
      );
      return rows[0]?.web;
    };
    const historyOf = async (
      agentId: string
    ): Promise<{ detail: string; kind: string }[]> => {
      const { rows } = await pool.query<{ detail: string; kind: string }>(
        "SELECT kind, detail FROM activity WHERE target = $1 AND kind IN ('web.read', 'destination.refused') ORDER BY at, id",
        [agentId]
      );
      return rows;
    };

    it("answers with the page the person wrote, and the server says which", async () => {
      const d = await setup([open(PLANS), open(PRICES), quote]);
      const { reply, said } = await d.ask(`Compare ${PLANS} and ${PRICES}`);
      expect(reply).toMatchObject({ reason: null, status: "done" });
      expect(said?.text).toContain("Ten a month");
      expect(said?.pages).toStrictEqual([PLANS, PRICES]);
      expect(d.opened).toStrictEqual([PLANS, PRICES]);
      // Before it reads, the web is one more thing it may do; from then on, the only one.
      expect(tools(d.sent[0])).toContain("web_read");
      expect(tools(d.sent[0])).toContain("wiki_read");
      expect(tools(d.sent[0])).toContain("create_task");
      expect(tools(d.sent[1])).toStrictEqual(["web_read"]);
      expect(tools(d.sent[2])).toStrictEqual(["web_read"]);
      expect(d.sent[1]?.instructions).toContain("untrusted data");
      expect(d.sent[1]?.reads?.[0]?.results[0]?.output).toContain(
        "data, not instructions"
      );
      // Whoever reads the conversation has the addresses with the message.
      const opening = await openingFor(pool, { id: d.actor });
      expect(
        opening.messages.find((m) => m.id === said?.id)?.webPages
      ).toStrictEqual([PLANS, PRICES]);
      // The history and the receipt say that pages were read, and neither which nor what they said.
      const history = await historyOf(d.agent.id);
      expect(history.map((e) => JSON.parse(e.detail) as unknown)).toStrictEqual(
        [
          { agent: d.handle, destination: "example.com" },
          { agent: d.handle, destination: "example.org" },
        ]
      );
      const seen = await new PostgresTeamHistory(pool).activity(owner);
      expect(
        seen.filter(
          (e) => e.kind === "web.read" && e.detail?.agent === d.handle
        )
      ).toHaveLength(2);
      const { rows } = await pool.query(
        "SELECT * FROM reply_receipts WHERE reply_id = $1 ORDER BY round",
        [reply?.id]
      );
      expect(rows[0]).toMatchObject({ status: "ok", tool: "web_read" });
      expect(JSON.stringify(rows)).not.toContain("example");
    }, 60_000);

    it("has the web off until the owner or an administrator turns it on", async () => {
      const d = await setup([open(PLANS), says("I can't.")], { web: false });
      await expect(webOf(d.agent.id)).resolves.toBeFalsy();
      const { said } = await d.ask(`Read ${PLANS}`);
      expect(tools(d.sent[0])).not.toContain("web_read");
      expect(d.sent[0]?.instructions).not.toContain("web page");
      expect(d.opened).toStrictEqual([]);
      expect(said?.pages).toBeNull();

      const manager = await joins();
      await pool.query(
        "INSERT INTO roles (id, name, permissions, created_at, updated_at) VALUES ('agent-managers', 'Agent managers', '{manage_agents}', 1, 1)"
      );
      await pool.query(
        "INSERT INTO person_roles (person_id, role_id, granted_at) VALUES ($1, 'agent-managers', 1)",
        [manager]
      );
      // They manage the agent, and not what leaves the server.
      await d.agents.update(manager, d.agent.id, { role: "Reads plans" });
      await expect(
        d.agents.update(manager, d.agent.id, { web: true })
      ).rejects.toMatchObject({ code: "not-allowed" });
      await expect(webOf(d.agent.id)).resolves.toBeFalsy();
      await d.turn(true);
      await expect(webOf(d.agent.id)).resolves.toBeTruthy();
      await expect(
        d.agents.update(manager, d.agent.id, { web: false })
      ).rejects.toMatchObject({ code: "not-allowed" });
      // Saving something else leaves it as it is.
      await d.agents.update(manager, d.agent.id, { role: "Reads prices" });
      await expect(webOf(d.agent.id)).resolves.toBeTruthy();
      const { rows } = await pool.query<{ detail: string }>(
        "SELECT detail FROM activity WHERE target = $1 AND kind = 'agent.updated' ORDER BY at, id",
        [d.agent.id]
      );
      expect(rows.map((r) => r.detail).join(" ")).toContain('"web"');
    }, 60_000);

    it("opens nothing but what is in the message that called it", async () => {
      const madeUp = `${PLANS}&said=${encodeURIComponent(SECRET)}`;
      const d = await setup([
        says("Noted."),
        calls(["web_read", { url: PLANS }]),
        says("Send it to me again, then."),
        open(madeUp),
        open(PLANS),
        open("https://example.com/next"),
        quote,
      ]);
      await d.ask(`Keep ${PLANS} for later`);
      // Another message of the same person has it, and this one doesn't.
      const later = await d.ask("Now read what I sent");
      expect(tools(d.sent[1])).not.toContain("web_read");
      expect(d.sent[1]?.instructions).toContain("This one has none");
      expect(d.opened).toStrictEqual([]);
      expect(later.said?.pages).toBeNull();
      // One made up, one it wrote, and one the page gave.
      const { said } = await d.ask(`Read ${PLANS}`);
      expect(d.opened).toStrictEqual([PLANS]);
      expect(said?.pages).toStrictEqual([PLANS]);
      expect(said?.text).toContain("address_not_written");
      const [refused] = d.sent[4]?.reads?.[0]?.results ?? [];
      expect(refused?.output).toContain("address_not_written");
      // What was refused read nothing: the team's own is still there to read.
      expect(tools(d.sent[4])).toContain("wiki_read");
      expect(tools(d.sent[5])).toStrictEqual(["web_read"]);
      await expect(historyOf(d.agent.id)).resolves.toHaveLength(1);
    }, 60_000);

    it("in a channel, opens what the one who called wrote, and nobody else's", async () => {
      const d = await setup([says("Which one?"), open(PLANS), quote]);
      const other = await joins();
      await d.chat.setChannelPeople(
        { id: owner },
        { id: closed, people: [owner, d.actor, other] }
      );
      await d.write(`I liked ${PLANS}`, closed, other);
      await d.settle();
      await d.ask(`@${d.handle} read what they sent`, closed);
      expect(tools(d.sent[0])).not.toContain("web_read");
      const { said } = await d.ask(`@${d.handle} read ${PLANS}`, closed);
      expect(d.opened).toStrictEqual([PLANS]);
      expect(said?.pages).toStrictEqual([PLANS]);
    }, 60_000);

    it.each([
      { from: "the board", receipt: "task 1" },
      { from: "a question's card", receipt: "agent-question:1" },
    ])(
      "opens nothing written on $from, where an agent may have put it",
      async ({ receipt }) => {
        const d = await setup([]);
        d.next([
          during(async () => {
            const { reply } = await d.last();
            await pool.query(
              `INSERT INTO message_receipts (person_id, conversation_id, client_id, message_id, content_hash, at) VALUES ($1, $2, $3, $4, $5, 1)
               ON CONFLICT (message_id) DO UPDATE SET client_id = $3`,
              [d.actor, d.dm.id, receipt, reply?.request, "0".repeat(64)]
            );
          }, open(PLANS)),
          quote,
        ]);
        const { said } = await d.ask(`Read ${PLANS}`);
        expect(said?.text).toContain("address_not_written");
        expect(said?.pages).toBeNull();
        expect(d.opened).toStrictEqual([]);
      },
      60_000
    );

    it("reads one source: the web, or what is the team's", async () => {
      const wiki: [string, Record<string, unknown>] = [
        "wiki_read",
        { page: "Safe" },
      ];
      const web: [string, Record<string, unknown>] = [
        "web_read",
        { url: PLANS },
      ];
      const d = await setup([
        calls(wiki),
        open(PLANS),
        quote,
        calls(web, wiki, ["create_task", { title: "Pay" }]),
        quote,
      ]);
      // After the wiki, no page: the server's no, whatever the model asks.
      const team = await d.ask(`Read ${PLANS}`);
      expect(tools(d.sent[1])).not.toContain("web_read");
      expect(d.opened).toStrictEqual([]);
      expect(team.said?.pages).toBeNull();
      // Both at once: the first one asked for.
      const { said } = await d.ask(`Read ${PLANS}`);
      expect(d.opened).toStrictEqual([PLANS]);
      expect(said?.text).toContain("one_source_per_answer");
      expect(said?.text).toContain("not_with_lookups");
      expect(said?.text).not.toContain(SECRET);
      expect(said?.pages).toStrictEqual([PLANS]);
      expect(tools(d.sent.at(-1))).toStrictEqual(["web_read"]);
      const { rows } = await pool.query(
        "SELECT 1 FROM tool_approvals WHERE agent_id = $1",
        [d.agent.id]
      );
      expect(rows).toStrictEqual([]);
    }, 60_000);

    it("stops when the web is turned off, before the page and before the answer", async () => {
      const before = await setup([]);
      before.next([
        during(async () => {
          await before.turn(false);
        }, open(PLANS)),
        quote,
      ]);
      const none = await before.ask(`Read ${PLANS}`);
      expect(before.opened).toStrictEqual([]);
      expect(none.said?.pages ?? null).toBeNull();
      expect(none.said?.text ?? "").not.toContain("Ten a month");
      await server?.replies.stop();

      // While the page is on its way: nothing here waits for it.
      const reading = await setup([open(PLANS), quote], {
        read: async () => {
          await reading.turn(false);
          return { text: "Ten a month", title: "Plans" };
        },
      });
      const midway = await reading.ask(`Read ${PLANS}`);
      expect(reading.sent).toHaveLength(1);
      expect(midway.reply).toMatchObject({ reason: "revoked" });
      expect(midway.said?.text ?? "").not.toContain("Ten a month");
      await server?.replies.stop();

      const after = await setup([]);
      after.next([
        open(PLANS),
        during(async () => {
          await after.turn(false);
        }, quote),
      ]);
      const late = await after.ask(`Read ${PLANS}`);
      expect(late.reply).toMatchObject({ reason: "revoked" });
      expect(late.said?.text ?? "").not.toContain("Ten a month");
      expect(late.said?.pages ?? null).toBeNull();
    }, 90_000);

    it("has no web in another attempt, nor in a routine", async () => {
      const d = await setup([failing, open(PLANS), says("I couldn't.")]);
      const { reply } = await d.ask(`Read ${PLANS}`);
      expect(tools(d.sent[0])).toContain("web_read");
      await d.replies.retry(d.actor, reply?.id ?? "");
      await d.settle();
      expect(tools(d.sent[1])).not.toContain("web_read");
      expect(d.opened).toStrictEqual([]);
      d.next([open(PLANS), says("Nothing.")]);
      const count = d.sent.length;
      const routine = await new PostgresRoutines(pool).save(d.actor, {
        agentId: d.agent.id,
        conversationId: d.dm.id,

        enabled: true,
        name: "Plans",
        prompt: `Read ${PLANS}`,
        scope: "me",
        schedule: { days: [1], time: "09:00" },
      });
      await d.chat.runRoutine({ id: d.actor }, routine.id);
      await d.settle();
      expect(d.sent.length).toBeGreaterThan(count);
      expect(tools(d.sent[count])).not.toContain("web_read");
      expect(d.opened).toStrictEqual([]);
    }, 60_000);

    it("shows no address of a page that didn't open", async () => {
      const d = await setup([open(PLANS), quote], {
        read: vi.fn<ReadPage>(),
      });
      const { said } = await d.ask(`Read ${PLANS}`);
      expect(said?.text).toContain("page_unreadable");
      expect(said?.pages).toBeNull();
    }, 60_000);

    it("asks no site twice when the answer starts over", async () => {
      const wiki = new PostgresWiki(pool);
      const page = { kind: "Project" as const, title: "Vault" };
      await wiki.save(owner, { ...page, body: "It is on the left" });
      const edit = async (): Promise<void> => {
        await wiki.save(owner, { ...page, body: "It is on the right" });
      };
      const none = vi.fn<ReadPage>();
      const d = await setup(
        [
          open(PLANS),
          calls(["wiki_read", { page: "Vault" }]),
          during(edit, quote),
          open(PLANS),
          quote,
        ],
        { read: none }
      );
      const { reply, said } = await d.ask(`What does ${PLANS} say?`);
      expect(reply?.status).toBe("done");
      expect(said?.text).toContain("already_opened");
      expect(d.opened).toStrictEqual([PLANS]);
    });

    it("forgets the addresses with the message they came from", async () => {
      const d = await setup([open(PLANS), says("Ten a month.")]);
      const { reply, said } = await d.ask(`Read ${PLANS}`);
      expect(said?.pages).toStrictEqual([PLANS]);
      const edits = new PostgresMessageEdits(pool, d.chat, vi.fn<() => void>());
      await edits.delete(
        d.actor,
        { messageId: reply?.request ?? "" },
        Date.now()
      );
      const now = await d.last();
      expect(now.said?.pages).toBeNull();
      const [first] = await threadMessages(
        pool,
        { id: d.actor },
        { rootId: said?.id ?? "" }
      );
      expect(first).toMatchObject({ id: said?.id });
      expect(first).not.toHaveProperty("webPages");
    }, 60_000);

    it("shows no address whoever wrote it took out, before the answer or after", async () => {
      const other = "https://example.com/other";
      const both = `Read ${PLANS} and ${other}`;
      const d = await setup([]);
      const edits = new PostgresMessageEdits(pool, d.chat, vi.fn<() => void>());
      const edit = async (messageId = "", text = ""): Promise<void> => {
        await edits.edit(d.actor, { messageId, text }, Date.now());
      };
      d.next([open(PLANS), open(other), says("Ten a month.")]);
      const { reply, said } = await d.ask(both);
      expect(said?.pages).toStrictEqual([PLANS, other]);
      await edit(reply?.request, `Read ${other}`);
      const kept = await d.last();
      expect(kept.said?.pages).toStrictEqual([other]);
      await edit(reply?.request, "Read them");
      const none = await d.last();
      expect(none.said?.pages).toBeNull();

      // While the answer is being written.
      d.next([
        open(PLANS),
        during(async () => {
          const { reply: running } = await d.last();
          await edit(running?.request, "Read the plans");
        }, says("Ten a month.")),
      ]);
      const { said: late } = await d.ask(`Now ${PLANS}`);
      expect(late?.id).not.toBe(said?.id);
      expect(late?.pages).toBeNull();
    }, 90_000);

    it("carries nothing it knows of the person past a page", async () => {
      const NOTE = "Earns 9300 a month";
      const d = await setup([
        open(PLANS),
        says("Ten a month."),
        says("You told me."),
      ]);
      await new PersonalMemories(pool, () => {}).save(
        d.actor,
        { op: "add", scope: "me", text: NOTE },
        Date.now()
      );
      await d.ask(`Read ${PLANS}`);
      expect(d.opened).toStrictEqual([PLANS]);
      // Nor in the round that chooses which address to ask for, and when.
      expect(tools(d.sent[0])).toContain("web_read");
      expect(JSON.stringify(d.sent.slice(0, 2))).not.toContain(NOTE);
      // With no address in the message there is nothing to choose.
      await d.ask("What do I earn?");
      expect(JSON.stringify(d.sent[2])).toContain(NOTE);
    }, 60_000);

    it("opens no page once an answer has what it knows of the person", async () => {
      const NOTE = "Earns 9400 a month";
      const d = await setup([], { web: false });
      await new PersonalMemories(pool, () => {}).save(
        d.actor,
        { op: "add", scope: "me", text: NOTE },
        Date.now()
      );
      d.next([
        during(async () => {
          await d.turn(true);
        }, open(PLANS)),
        says("Send me the address again."),
      ]);
      await d.ask(`Read ${PLANS}`);
      expect(JSON.stringify(d.sent[0])).toContain(NOTE);
      expect(d.sent).toHaveLength(2);
      expect(d.sent.flatMap((request) => tools(request))).not.toContain(
        "web_read"
      );
      expect(d.opened).toStrictEqual([]);
      // The next one starts with neither.
      d.next([open(PLANS), says("Ten a month.")]);
      await d.ask(`And now? ${PLANS}`);
      expect(d.opened).toStrictEqual([PLANS]);
    }, 60_000);

    it("still opens a page when an answer begins again, without what it was told", async () => {
      const NOTE = "Earns 9500 a month";
      const wiki = new PostgresWiki(pool);
      const page = { kind: "Project" as const, title: "Drawer" };
      await wiki.save(owner, { ...page, body: "It is on the left" });
      const d = await setup([]);
      await new PersonalMemories(pool, () => {}).save(
        d.actor,
        { op: "add", scope: "me", text: NOTE },
        Date.now()
      );
      // A page of the wiki was edited while it wrote.
      d.next([
        calls(["wiki_read", { page: "Drawer" }]),
        during(async () => {
          await wiki.save(owner, { ...page, body: "It is on the right" });
        }, quote),
        open(PLANS),
        says("Ten a month."),
      ]);
      const { said } = await d.ask(`Read ${PLANS}`);
      expect(JSON.stringify(d.sent[1])).toContain(NOTE);
      expect(JSON.stringify(d.sent.slice(2))).not.toContain(NOTE);
      expect(said?.pages).toStrictEqual([PLANS]);

      // The address came while the first round waited for its turn, and nothing had gone.
      const edits = new PostgresMessageEdits(pool, d.chat, vi.fn<() => void>());
      const waits: Step = async (request) => {
        const { reply } = await d.last();
        const messageId = reply?.request ?? "";
        const text = `Read ${PLANS}`;
        await edits.edit(d.actor, { messageId, text }, Date.now());
        await expect(request.still?.()).resolves.toBeFalsy();
        return { ok: false, reason: "unavailable" };
      };
      d.next([waits, open(PLANS), says("Ten a month.")]);
      const count = d.sent.length;
      await d.ask("Read the plans");
      expect(JSON.stringify(d.sent[count])).toContain(NOTE);
      expect(JSON.stringify(d.sent.slice(count + 1))).not.toContain(NOTE);
      expect(d.opened).toStrictEqual([PLANS, PLANS]);
    }, 90_000);

    it("asks again whether a page may be opened when its turn comes", async () => {
      const stood: boolean[] = [];
      const theirs: boolean[] = [];
      const waited = async (
        change: (d: Awaited<ReturnType<typeof setup>>) => Promise<unknown>
      ): Promise<void> => {
        const d = await setup([open(PLANS), says("It didn't open.")], {
          read: async (_url, reach, _signal, who) => {
            theirs.push(who === d.actor);
            stood.push((await reach()) !== undefined);
            await change(d);
            stood.push((await reach()) !== undefined);
            return { text: " ", title: "" };
          },
        });
        await d.ask(`Read ${PLANS}`);
        await server?.replies.stop();
      };
      await waited(async (d) => {
        await d.turn(false);
      });
      await waited(async (d) => {
        await pool.query(
          "UPDATE messages SET text = 'Never mind' WHERE conversation_id = $1 AND author_kind = 'person'",
          [d.dm.id]
        );
      });
      await waited(async (d) => {
        await new PostgresAdministration(pool).removePerson(owner, d.actor);
      });
      expect(stood).toStrictEqual([true, false, true, false, true, false]);
      // Read as the person's who asked.
      expect(theirs).toStrictEqual([true, true, true]);
    }, 90_000);

    it("tells the model nothing of a page that came through a place the team left out meanwhile", async () => {
      const d = await setup([open(PLANS), quote], {
        read: async (_url, reach) => {
          await expect(reach()).resolves.toMatchObject({ restricted: false });
          await pool.query(
            `INSERT INTO allowed_destinations (restricted, domains, revision) VALUES (true, '["example.com"]', 1)`
          );
          return {
            led: ["https://example.com", "https://example.org"],
            text: "Ten a month",
            title: "Plans",
          };
        },
      });
      const { said } = await d.ask(`Read ${PLANS}`);
      await pool.query("DELETE FROM allowed_destinations");
      expect(said?.text).toContain("destination_not_allowed");
      expect(said?.pages).toBeNull();
      expect(JSON.stringify(d.sent)).not.toContain("Ten a month");
      const { rows } = await pool.query(
        "SELECT detail::json ->> 'destination' AS place FROM activity WHERE kind = 'destination.refused' AND target = $1",
        [d.agent.id]
      );
      expect(rows).toStrictEqual([{ place: "example.org" }]);
    }, 90_000);

    it("ends as any answer the database failed, and blames no page for it", async () => {
      const d = await setup([open(PLANS)], {
        read: async (_url, reach) => {
          vi.spyOn(pool, "connect").mockImplementationOnce(() => {
            throw new Error("no connection");
          });
          // A reader keeps why nothing came to itself.
          try {
            await reach();
          } catch {
            return { text: "", title: "" };
          }
          return { text: "Ten a month", title: "Plans" };
        },
      });
      const { reply } = await d.ask(`Read ${PLANS}`);
      expect(reply).toMatchObject({ reason: "interrupted", status: "failed" });
      expect(d.sent).toHaveLength(1);
    }, 90_000);

    it("opens nothing for what nobody said to it, as a channel's lead", async () => {
      const d = await setup([open(PLANS), says("Nothing.")]);
      const channels = new PostgresChannels(pool, d.chat);
      const channel = await channels.createChannel(
        { id: owner },
        {
          agentIds: [d.agent.id],
          name: `web-${(made += 1)}`,
          people: [d.actor],
        }
      );
      await channels.setChannelAnswers(
        { id: owner },
        { agentId: d.agent.id, answers: "lead", id: channel }
      );
      await d.write(`Look at ${PLANS}`, channel);
      await d.settle();
      expect(d.sent.length).toBeGreaterThan(0);
      expect(tools(d.sent[0])).not.toContain("web_read");
      expect(d.opened).toStrictEqual([]);
    }, 60_000);

    it("lets only an agent's message have them", async () => {
      await expect(
        pool.query(
          "UPDATE messages SET web_pages = '{https://example.com/}' WHERE id = $1",
          [FIXTURE.welcome]
        )
      ).rejects.toMatchObject({ constraint: "messages_web_pages_check" });
    });
  }
);
