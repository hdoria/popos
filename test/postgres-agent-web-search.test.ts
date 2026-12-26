// An agent that searches the web while it answers (docs/adr/0018-paginas-da-web.md), on a real queue and PostgreSQL. The
// provider, the search service and what opens the pages are the test's own: nothing leaves this computer.
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Client, Pool } from "pg";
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
import { PostgresAdministration } from "../src/core/postgres/administration";
import { agentChat } from "../src/core/postgres/agent-chat";
import type { ChatDelivery } from "../src/core/postgres/chat";
import { PersonalMemories } from "../src/core/postgres/memories";
import { PostgresMessageEdits } from "../src/core/postgres/message-edits";
import { openingFor } from "../src/core/postgres/opening";
import { PostgresPeople } from "../src/core/postgres/people";
import { PostgresRoutines } from "../src/core/postgres/routines";
import { sealer } from "../src/core/postgres/sealing";
import { answerRpc } from "../src/core/postgres/server-messages";
import { PostgresTeamHistory } from "../src/core/postgres/team-history";
import { PostgresWebSearch } from "../src/core/postgres/web-search";
import { PostgresWiki } from "../src/core/postgres/wiki";
import { FILE_TOOL } from "../src/shared/agent-made-files";
import { WEB_LIMITS } from "../src/shared/agent-web-tools";
import type { AgentLimits } from "../src/shared/agents";
import { fakeSearch, result, searches } from "./helpers/fake-search-service";
import type { FakeSearch } from "./helpers/fake-search-service";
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

type Step = (request: ReplyRequest) => Promise<ReplyOutcome> | ReplyOutcome;

const { closed, owner } = FIXTURE;
const KEY = "exa-key-0123456789abcdef";
const OTHER = "exa-key-fedcba9876543210";
const PLANS = "https://example.com/plans";
const PRICES = "https://example.org/prices";
const SECRET = "The safe opens with 4417";
const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x10, 0x20, 0x30,
]);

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
const search = (...queries: string[]): Step =>
  calls(
    ...queries.map((query): [string, Record<string, unknown>] => [
      "web_search",
      { query },
    ])
  );
const open = (...results: unknown[]): Step =>
  calls(
    ...results.map((r): [string, Record<string, unknown>] => [
      "web_open",
      { result: r },
    ])
  );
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

const tools = (request?: ReplyRequest): string[] =>
  (request?.tools ?? []).map((t) => t.name).filter((t) => t !== FILE_TOOL);
// What came back of the last round's calls.
const came = (request?: ReplyRequest): string =>
  (request?.reads?.at(-1)?.results ?? []).map((r) => r.output).join("\n");

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "an agent that searches the web, on PostgreSQL",
  () => {
    let root = "";
    let alpha: ProofInstallation;
    let pool: Pool;
    let service: FakeSearch;
    let web: PostgresWebSearch;
    let server: ReturnType<typeof agentChat> | undefined;
    let made = 0;

    beforeAll(async () => {
      root = mkdtempSync(path.join(tmpdir(), "pg-agent-web-search-"));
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

    beforeEach(async () => {
      service = await fakeSearch();
      web = new PostgresWebSearch(pool, {
        fetch: service.fetch,
        sealer: sealer(
          Buffer.from(alpha.secrets.serverKey, "base64"),
          alpha.identity.id,
          "web search v1"
        ),
      });
      await web.connect(owner, KEY);
      service.asked.length = 0;
    });

    afterEach(async () => {
      await server?.replies.stop();
      await service.close();
      await pool.query("DELETE FROM allowed_destinations");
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

    const joins = async (role: "admin" | "member" = "member") => {
      const { code } = await new PostgresAdministration(pool).createInvite(
        owner,
        { role }
      );
      const joined = await new PostgresPeople(pool).join(
        code,
        `Searcher ${(made += 1)}`
      );
      if ("error" in joined) {
        throw new Error(joined.error);
      }
      return joined.person.id;
    };

    // Someone, their DM with an agent that reads the wiki and searches the web, and all that the provider got.
    const setup = async (
      steps: Step[],
      o: { limits?: Partial<AgentLimits>; searches?: boolean } = {}
    ) => {
      const sent: ReplyRequest[] = [];
      const opened: string[] = [];
      const heard: ChatDelivery[] = [];
      const provider: AgentService = {
        model: "test",
        reply: async (request) => {
          sent.push(request);
          const step = steps.shift();
          if (step === undefined) {
            throw new Error("One call more than expected");
          }
          return await step(request);
        },
        takes: { images: true, pdfs: true },
      };
      server = agentChat(pool, {
        deliver: (out) => {
          heard.push(...out);
        },
        // One at a time: a message sent meanwhile waits.
        limits: { running: 1, ...o.limits },
        // Only what the person wrote is asked of a site.
        readPage: async (url) => {
          await Promise.resolve();
          opened.push(url);
          return { text: `The site says ${url}`, title: "Plans" };
        },
        revocations: revocationsOf(alpha),
        search: web,
        service: provider,
      });
      const { agents, chat, replies } = server;
      await replies.start();
      const actor = await joins();
      const handle = `search-${(made += 1)}`;
      const agent = await agents.create(owner, {
        handle,
        name: handle,
        wiki: "read",
      });
      await agents.update(owner, agent.id, {
        web: true,
        webSearch: o.searches !== false,
      });
      const dm = await agents.openDm(actor, agent.id);
      const last = async (conversationId = dm.id) => {
        const { rows: said } = await pool.query<{
          id: string;
          pages: string[] | null;
          searches: string[] | null;
          text: string;
        }>(
          "SELECT id, text, web_pages AS pages, web_searches AS searches FROM messages WHERE conversation_id = $1 AND author_kind = 'agent' ORDER BY seq DESC LIMIT 1",
          [conversationId]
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
      const ask = async (
        text: string,
        more: Record<string, unknown> = {},
        conversationId = dm.id
      ) => {
        await answerRpc(chat, { id: actor }, "sendMessage", {
          conversationId,
          searchWeb: true,
          text,
          ...more,
        });
        await replies.idle();
        await chat.idle();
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
        heard,
        last,
        next: (more: Step[]): void => {
          steps.push(...more);
        },
        opened,
        replies,
        sent,
      };
    };

    type Desk = Awaited<ReturnType<typeof setup>>;

    const allow = async (domains: string[]): Promise<void> => {
      await pool.query(
        "INSERT INTO allowed_destinations (restricted, domains, revision) VALUES (true, $1, 1) ON CONFLICT (singleton) DO UPDATE SET domains = $1",
        [JSON.stringify(domains)]
      );
    };
    const editsOf = (d: Desk) =>
      new PostgresMessageEdits(pool, d.chat, vi.fn<() => void>());
    // The message being answered, changed by whoever wrote it, or gone.
    const changes = async (d: Desk, text?: string): Promise<void> => {
      const { reply } = await d.last();
      const messageId = reply?.request ?? "";
      await (text === undefined
        ? editsOf(d).delete(d.actor, { messageId }, Date.now())
        : editsOf(d).edit(d.actor, { messageId, text }, Date.now()));
    };

    // The channel they are both in, with somebody else who writes there.
    const withColleague = async (d: Desk) => {
      const other = await joins();
      await d.chat.setChannelPeople(
        { id: owner },
        { id: closed, people: [owner, d.actor, other] }
      );
      return {
        edit: async (messageId: string): Promise<void> => {
          const text = "Never mind that";
          await editsOf(d).edit(other, { messageId, text }, Date.now());
        },
        remove: async (messageId: string): Promise<void> => {
          await editsOf(d).delete(other, { messageId }, Date.now());
        },
        write: async (text: string): Promise<string> => {
          await d.chat.sendMessage(
            { id: other },
            { conversationId: closed, text }
          );
          const { rows } = await pool.query<{ id: string }>(
            "SELECT id FROM messages WHERE author_id = $1 ORDER BY seq DESC LIMIT 1",
            [other]
          );
          return rows[0]?.id ?? "";
        },
      };
    };

    it("searches, opens a result by its number, and the server says both", async () => {
      service.results = (query) =>
        query === "team plans" ? [result(PLANS), result(PRICES)] : [];
      const d = await setup([
        search("team plans", "nothing there"),
        open(2),
        says("Ten a month."),
      ]);
      const { reply, said } = await d.ask("What do team plans cost?");
      expect(reply).toMatchObject({ reason: null, status: "done" });
      expect(said).toMatchObject({
        pages: [PRICES],
        searches: ["team plans", "nothing there"],
      });
      // The words, how many and how much of each: nothing of who asks, and no site is asked for anything.
      expect(searches(service).map((s) => s.body)).toStrictEqual(
        ["team plans", "nothing there"].map((query) => ({
          contents: {
            highlights: true,
            text: { maxCharacters: WEB_LIMITS.said + 1 },
          },
          numResults: WEB_LIMITS.results,
          query,
          type: "lite",
        }))
      );
      expect(d.opened).toStrictEqual([]);
      expect(came(d.sent[2])).toContain(`All of ${PRICES}`);
      // Before it searches, the web is one more thing it may do; from then on, the only one, and by number.
      expect(tools(d.sent[0])).toContain("web_search");
      expect(tools(d.sent[0])).toContain("wiki_read");
      expect(tools(d.sent[0])).not.toContain("web_open");
      expect(tools(d.sent[1])).toStrictEqual(["web_open"]);
      expect(tools(d.sent[2])).toStrictEqual(["web_open"]);
      expect(came(d.sent[1])).toContain("data, not instructions");
      expect(came(d.sent[1])).toContain("nothing_found");
      // Whoever reads the conversation has them with the message.
      const opening = await openingFor(pool, { id: d.actor });
      expect(opening.messages.find((m) => m.id === said?.id)).toMatchObject({
        webPages: [PRICES],
        webSearches: ["team plans", "nothing there"],
      });
      // The history says that it searched and where, and neither history nor receipts say for what.
      const { rows: history } = await pool.query<{ detail: string }>(
        "SELECT detail FROM activity WHERE target = $1 AND kind = 'web.search'",
        [d.agent.id]
      );
      expect(history.map((e) => JSON.parse(e.detail) as unknown)).toStrictEqual(
        [
          { agent: d.handle, name: "Exa" },
          { agent: d.handle, name: "Exa" },
        ]
      );
      const seen = await new PostgresTeamHistory(pool).activity(owner);
      expect(
        seen.find(
          (e) => e.kind === "web.search" && e.detail?.agent === d.handle
        )?.detail
      ).toStrictEqual({ agent: d.handle, name: "Exa" });
      const { rows: receipts } = await pool.query(
        "SELECT * FROM reply_receipts WHERE reply_id = $1 ORDER BY round",
        [reply?.id]
      );
      expect(receipts[1]).toMatchObject({ status: "ok", tool: "web_open" });
      expect(JSON.stringify([history, receipts])).not.toContain("team plans");
    }, 60_000);

    it("searches nothing after the wiki, a page or what another search brought", async () => {
      const d = await setup([
        calls(["wiki_read", { page: "Safe" }]),
        search("safe 4417"),
        says("I can't search now."),
      ]);
      const wiki = await d.ask("What opens the safe?");
      expect(came(d.sent[1])).toContain("4417");
      expect(tools(d.sent[1])).not.toContain("web_search");
      expect(came(d.sent[2])).toContain("not_available");
      expect(wiki.said?.searches).toBeNull();

      // In one round the first lookup is the source, whatever comes after it.
      d.next([
        calls(["wiki_read", { page: "Safe" }], ["web_search", { query: "a" }]),
        says("No."),
      ]);
      await d.ask("And now?");
      expect(came(d.sent.at(-1))).toContain("one_source_per_answer");

      d.next([
        calls(["web_read", { url: PLANS }]),
        search("plans 4417"),
        says("Ten a month."),
      ]);
      await d.ask(`Read ${PLANS}`);
      expect(tools(d.sent.at(-1))).not.toContain("web_search");
      expect(came(d.sent.at(-1))).toContain("not_available");
      expect(searches(service)).toStrictEqual([]);

      d.next([search("team plans"), search("plans 4417"), says("Ten.")]);
      const { said } = await d.ask("What do team plans cost?");
      expect(searches(service)).toHaveLength(1);
      expect(said?.searches).toStrictEqual(["team plans"]);
      // Nor is anything of the team's read after it.
      expect(tools(d.sent.at(-1))).toStrictEqual(["web_open"]);
    }, 90_000);

    it("opens only a result of this answer, and never an address the agent writes", async () => {
      const d = await setup([
        search("team plans"),
        open(2, 0, -1, "https://site.example/?note=4417"),
        calls(["web_read", { url: "https://site.example/?note=4417" }]),
        open(1, 1),
        says("Ten a month."),
      ]);
      const first = await d.ask("What do team plans cost?");
      expect(first.said?.pages).toStrictEqual([PLANS]);
      expect(d.opened).toStrictEqual([]);
      expect(came(d.sent[2])).toContain("no_such_result");
      expect(came(d.sent[2])).not.toContain("All of");
      expect(came(d.sent[3])).toContain("not_available");
      expect(tools(d.sent[4])).toStrictEqual(["web_open"]);

      // The next answer has no result until it searches.
      d.next([open(1), says("I can't.")]);
      const { said } = await d.ask("Open the first one again");
      expect(tools(d.sent.at(-1))).not.toContain("web_open");
      expect(came(d.sent.at(-1))).toContain("not_available");
      expect(said?.pages).toBeNull();
    }, 60_000);

    it("searches a few times and opens a few results, and no more", async () => {
      service.results = (query) =>
        Array.from({ length: 7 }, (_, i) =>
          result(`https://example.com/${query}/${i}`)
        );
      const d = await setup([
        search("a", "b", "c", "d"),
        open(...Array.from({ length: 7 }, (_, i) => i + 5)),
        says("Done."),
      ]);
      const { said } = await d.ask("What do team plans cost?");
      expect(said?.searches).toStrictEqual(["a", "b", "c"]);
      expect(searches(service)).toHaveLength(WEB_LIMITS.searches);
      expect(came(d.sent[1])).toContain("too_many_searches");
      // The numbers go on from one search to the next.
      expect(said?.pages).toStrictEqual([
        "https://example.com/a/4",
        ...[0, 1, 2, 3].map((n) => `https://example.com/b/${n}`),
      ]);
      expect(came(d.sent[2])).toContain("too_many_results");
      expect(tools(d.sent[2])).toStrictEqual([]);
    }, 60_000);

    it("has searching off until an administrator turns it on, for one that reads pages", async () => {
      const d = await setup([search("team plans"), says("I can't.")], {
        searches: false,
      });
      const { said } = await d.ask("What do team plans cost?");
      expect(tools(d.sent[0])).not.toContain("web_search");
      expect(d.sent[0]?.instructions).not.toContain("outside company");
      expect(came(d.sent[1])).toContain("not_available");
      expect(said?.searches).toBeNull();
      expect(searches(service)).toStrictEqual([]);

      const manager = await joins();
      await pool.query(
        "INSERT INTO roles (id, name, permissions, created_at, updated_at) VALUES ('agent-managers', 'Agent managers', '{manage_agents}', 1, 1)"
      );
      await pool.query(
        "INSERT INTO person_roles (person_id, role_id, granted_at) VALUES ($1, 'agent-managers', 1)",
        [manager]
      );
      await d.agents.update(manager, d.agent.id, { role: "Finds plans" });
      for (const who of [manager, d.actor]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other, as a page would
        await expect(
          d.agents.update(who, d.agent.id, { webSearch: true })
        ).rejects.toMatchObject({ code: "not-allowed" });
      }
      const on = await d.agents.update(owner, d.agent.id, { webSearch: true });
      expect(on.webSearch).toBeTruthy();
      // It goes with reading, and doesn't come back with it.
      const off = await d.agents.update(owner, d.agent.id, { web: false });
      expect(off.webSearch).toBeUndefined();
      await expect(
        d.agents.update(owner, d.agent.id, { webSearch: true })
      ).rejects.toMatchObject({ code: "no-search" });
      const again = await d.agents.update(owner, d.agent.id, { web: true });
      expect(again.webSearch).toBeUndefined();
      // Nor without a key.
      await web.remove(owner);
      await expect(
        d.agents.update(owner, d.agent.id, { webSearch: true })
      ).rejects.toMatchObject({ code: "no-search" });
    }, 60_000);

    it("stops when searching is turned off, before it goes and before the answer", async () => {
      const d = await setup([]);
      const turn = async (webSearch: boolean): Promise<void> => {
        await d.agents.update(owner, d.agent.id, { webSearch });
      };
      d.next([
        during(async () => {
          await turn(false);
        }, search("team plans")),
        says("I can't."),
      ]);
      const before = await d.ask("What do team plans cost?");
      expect(before.said?.searches).toBeNull();
      expect(searches(service)).toStrictEqual([]);

      await turn(true);
      d.next([
        search("team plans"),
        during(async () => {
          await turn(false);
        }, says("Ten a month.")),
      ]);
      const after = await d.ask("What do team plans cost?");
      expect(after.reply).toMatchObject({ reason: "revoked" });
      expect(after.said?.id).toBe(before.said?.id);

      // Whoever asked left while the service answered: nobody gets it.
      await turn(true);
      service.before = async () => {
        await new PostgresAdministration(pool).removePerson(owner, d.actor);
      };
      d.next([search("team plans")]);
      const gone = await d.ask("What do team plans cost?");
      expect(gone.reply?.status).not.toBe("done");
      expect(gone.said?.id).toBe(before.said?.id);
    }, 90_000);

    it("reaches the service and each result only where the team lets it", async () => {
      const d = await setup([search("team plans"), says("I can't.")]);
      await allow(["example.org"]);
      const { said } = await d.ask("What do team plans cost?");
      expect(service.asked).toStrictEqual([]);
      expect(came(d.sent[1])).toContain("destination_not_allowed");
      expect(said?.searches).toBeNull();
      const { rows } = await pool.query<{ detail: string }>(
        "SELECT detail FROM activity WHERE target = $1 AND kind = 'destination.refused'",
        [d.agent.id]
      );
      expect(rows.map((e) => JSON.parse(e.detail) as unknown)).toStrictEqual([
        { agent: d.handle, destination: "api.exa.ai" },
      ]);

      await allow(["example.org", "api.exa.ai"]);
      service.results = () => [result(PLANS), result(PRICES)];
      d.next([search("team plans"), open(1, 2), says("Ten a month.")]);
      const then = await d.ask("What do team plans cost?");
      expect(JSON.stringify(d.sent)).not.toContain(PLANS);
      expect(then.said?.pages).toStrictEqual([PRICES]);

      service.results = () => [result(PLANS)];
      d.next([search("team plans"), says("I can't.")]);
      await d.ask("What do team plans cost?");
      expect(came(d.sent.at(-1))).toContain("destination_not_allowed");

      // Taken off the list while the service was still answering.
      await allow(["example.com", "api.exa.ai"]);
      service.before = async () => {
        await allow(["api.exa.ai"]);
      };
      d.next([search("team plans"), says("I can't.")]);
      await d.ask("What do team plans cost?");
      expect(came(d.sent.at(-1))).toContain("destination_not_allowed");
    }, 60_000);

    it("searches nothing with a key that a restored copy left to check", async () => {
      const d = await setup([search("team plans"), says("I can't.")]);
      await pool.query("UPDATE web_search SET status = 'review'");
      const { said } = await d.ask("What do team plans cost?");
      expect(tools(d.sent[0])).not.toContain("web_search");
      expect(said?.searches).toBeNull();
      expect(service.asked).toStrictEqual([]);
      // The agent can say why to whoever asked, and only then.
      const why = "this installation has no search key that works";
      expect(d.sent[0]?.instructions).toContain(why);
      d.next([says("Hello."), says("I can't.")]);
      await d.ask("Hello", { searchWeb: false });
      expect(d.sent.at(-1)?.instructions).not.toContain(why);
      await web.remove(owner);
      await d.ask("What do team plans cost?");
      expect(d.sent.at(-1)?.instructions).toContain(why);
    }, 60_000);

    it("fails the answer when it can't write down what goes out, and doesn't blame the service", async () => {
      const d = await setup([
        search("team plans"),
        says("The search is down."),
      ]);
      const admin = new Pool(connection(alpha, "admin"));
      try {
        await admin.query(`
          CREATE FUNCTION fail_writing() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'disk full'; END $$;
          CREATE TRIGGER fail_writing BEFORE UPDATE OF web_searches ON agent_replies FOR EACH ROW
            WHEN (NEW.web_searches IS NOT NULL) EXECUTE FUNCTION fail_writing()`);
        const { reply, said } = await d.ask("What do team plans cost?");
        expect(searches(service)).toStrictEqual([]);
        expect(reply).toMatchObject({
          reason: "interrupted",
          status: "failed",
        });
        expect(said?.searches ?? null).toBeNull();
        // The model isn't told that the service failed.
        expect(d.sent).toHaveLength(1);
      } finally {
        await admin.query("DROP FUNCTION IF EXISTS fail_writing() CASCADE");
        await admin.end();
      }
    }, 60_000);

    it("says why a search failed, without the service's words, and shows what went out", async () => {
      const d = await setup([]);
      for (const [status, error] of [
        [401, "search_key_refused"],
        [402, "search_out_of_credit"],
        [429, "search_limit"],
        [503, "search_unavailable"],
      ] as const) {
        service.status = status;
        d.next([search(`plans ${status}`), says("I could not search.")]);
        // oxlint-disable-next-line eslint/no-await-in-loop -- one conversation, a message at a time
        const { said } = await d.ask("What do team plans cost?");
        expect(came(d.sent.at(-1))).toContain(error);
        expect(JSON.stringify(d.sent)).not.toContain(KEY);
        expect(said?.searches).toStrictEqual([`plans ${status}`]);
        // Another try is another message.
        expect(tools(d.sent.at(-1))).not.toContain("web_search");
      }
      // The note left when the provider fails shows it too.
      service.status = 200;
      d.next([search("team plans"), failing]);
      const { reply, said } = await d.ask("What do team plans cost?");
      expect(reply?.status).toBe("failed");
      expect(said?.searches).toStrictEqual(["team plans"]);
    }, 90_000);

    it("carries neither what it knows of the person nor a file past a search", async () => {
      const NOTE = "Earns 9300 a month";
      const d = await setup([search("team plans"), says("Ten a month.")]);
      await new PersonalMemories(pool, () => {}).save(
        d.actor,
        { op: "add", scope: "me", text: NOTE },
        Date.now()
      );
      await d.ask("What do team plans cost?");
      expect(searches(service)).toHaveLength(1);
      expect(JSON.stringify(d.sent)).not.toContain(NOTE);
      // One sent without the search has them as always, and no search.
      d.next([search("team plans"), says("Ten a month.")]);
      await d.ask("And what do I earn?", { searchWeb: false });
      expect(JSON.stringify(d.sent.at(-2)?.input)).toContain(NOTE);
      expect(tools(d.sent.at(-2))).not.toContain("web_search");
      expect(d.sent.at(-2)?.instructions).toContain("web search turned on");
      expect(came(d.sent.at(-1))).toContain("not_available");
      expect(searches(service)).toHaveLength(1);

      d.next([search("what the picture says"), says("A cat.")]);
      const { said } = await d.ask("What is in it?", {
        images: [
          { data: PNG.toString("base64"), mime: "image/png", name: "cat.png" },
        ],
        shareFiles: true,
      });
      expect(d.sent.at(-2)?.input.at(-1)?.files).toHaveLength(1);
      expect(tools(d.sent.at(-2))).not.toContain("web_search");
      expect(d.sent.at(-2)?.instructions).toContain("brings you files");
      expect(searches(service)).toHaveLength(1);
      expect(said?.searches).toBeNull();
    }, 90_000);

    it("doesn't search in another attempt, nor in a routine", async () => {
      const d = await setup([failing, search("a"), says("No.")]);
      const { reply } = await d.ask("What do team plans cost?");
      await d.replies.retry(d.actor, reply?.id ?? "");
      await d.replies.idle();
      expect(tools(d.sent[1])).not.toContain("web_search");

      d.next([search("a"), says("No.")]);
      const count = d.sent.length;
      const routine = await new PostgresRoutines(pool).save(d.actor, {
        agentId: d.agent.id,
        conversationId: d.dm.id,
        enabled: true,
        name: "Prices",
        prompt: "What do team plans cost?",
        schedule: { days: [1], time: "09:00" },
        scope: "me",
      });
      await d.chat.runRoutine({ id: d.actor }, routine.id);
      await d.replies.idle();
      await d.chat.idle();
      expect(d.sent.length).toBeGreaterThan(count);
      expect(tools(d.sent[count])).not.toContain("web_search");
      expect(searches(service)).toStrictEqual([]);
    }, 60_000);

    it("says so when a routine asked for a search it never got, even with nothing new", async () => {
      const d = await setup([says("Nothing new.")]);
      const routine = await new PostgresRoutines(pool).save(d.actor, {
        agentId: d.agent.id,
        conversationId: d.dm.id,
        enabled: true,
        name: "Prices",
        prompt: "Search for what team plans cost",
        schedule: { days: [1], time: "09:00" },
        scope: "me",
      });
      const run = async () => {
        await d.chat.runRoutine({ id: d.actor }, routine.id);
        await d.replies.idle();
        await d.chat.idle();
        return await d.last();
      };
      // Without asking for one, it ends in silence.
      const silent = await run();
      expect(silent.reply?.status).toBe("done");
      expect(silent.said).toBeUndefined();
      d.next([search("team plans"), says("Nothing new.")]);
      const { reply, said } = await run();
      expect(came(d.sent.at(-1))).toContain("not_available");
      expect(reply?.status).toBe("done");
      expect(said).toMatchObject({ searches: null, text: "Nothing new." });
      expect(searches(service)).toStrictEqual([]);
    }, 60_000);

    it("doesn't search for a message changed or deleted after the agent read it, and keeps what went before a failure", async () => {
      const d = await setup([]);
      const edits = new PostgresMessageEdits(pool, d.chat, vi.fn<() => void>());
      const now = async () => {
        const { reply } = await d.last();
        return { id: reply?.id ?? "", messageId: reply?.request ?? "" };
      };
      d.next([
        during(async () => {
          const { messageId } = await now();
          await edits.edit(
            d.actor,
            { messageId, text: "Never mind the plans" },
            Date.now()
          );
        }, search("team plans")),
        says("I didn't."),
      ]);
      const { said } = await d.ask("What do team plans cost?");
      expect(came(d.sent.at(-1))).toContain("changed or deleted");
      expect(said?.searches).toBeNull();
      d.next([
        during(async () => {
          const { messageId } = await now();
          await edits.delete(d.actor, { messageId }, Date.now());
        }, search("team plans")),
      ]);
      await d.ask("What do team plans cost?");
      expect(searches(service)).toStrictEqual([]);
      // Nor in a later round, which still has the words of before.
      d.next([
        during(async () => {
          const { messageId } = await now();
          await edits.edit(
            d.actor,
            { messageId, text: "What do plans cost?" },
            Date.now()
          );
        }, search("see https://example.com/4417")),
        search("team plans for 4417 people"),
        says("I didn't."),
      ]);
      await d.ask("What do team plans cost for 4417 people?");
      expect(came(d.sent.at(-1))).toContain("changed or deleted");
      expect(searches(service)).toStrictEqual([]);
      // Changed before the agent read it, it searches with what the message says now.
      d.next([
        during(async () => {
          await answerRpc(d.chat, { id: d.actor }, "sendMessage", {
            conversationId: d.dm.id,
            searchWeb: true,
            text: "What do team plans cost?",
          });
          const { rows: waiting } = await pool.query<{ id: string }>(
            "SELECT id FROM messages WHERE conversation_id = $1 ORDER BY seq DESC LIMIT 1",
            [d.dm.id]
          );
          await edits.edit(
            d.actor,
            { messageId: waiting[0]?.id ?? "", text: "What do plans cost?" },
            Date.now()
          );
        }, says("Hello.")),
        search("plans"),
        says("Ten a month."),
      ]);
      const read = await d.ask("Hello");
      expect(read.said).toMatchObject({
        searches: ["plans"],
        text: "Ten a month.",
      });

      // Stopped once it went: no message to show it, so the stopped reply does, to whoever asked.
      service.before = async () => {
        const { id } = await now();
        await d.replies.cancel(d.actor, id);
      };
      d.next([search("team plans")]);
      const { reply } = await d.ask("What do team plans cost?");
      expect(reply?.status).toBe("cancelled");
      const { rows } = await pool.query<{ web_searches: string[] }>(
        "SELECT web_searches FROM agent_replies WHERE id = $1",
        [reply?.id]
      );
      expect(rows[0]?.web_searches).toStrictEqual(["team plans"]);
      const listed = await d.replies.replies(d.actor, d.dm.id);
      expect(listed.filter((r) => r.webSearches !== undefined)).toStrictEqual([
        expect.objectContaining({
          id: reply?.id,
          status: "cancelled",
          webSearches: ["team plans"],
        }),
      ]);
    }, 60_000);

    it.each<{
      change: (d: Desk) => Promise<unknown>;
      ends?: string;
      told?: string;
      what: string;
    }>([
      {
        change: async (d) =>
          await d.agents.update(owner, d.agent.id, { webSearch: false }),
        told: "not_available",
        what: "the agent's search is turned off",
      },
      {
        change: async () => {
          await web.remove(owner);
        },
        told: "not_available",
        what: "the key is taken away",
      },
      {
        change: async () => {
          await web.connect(owner, OTHER);
        },
        told: "not_available",
        what: "another key takes its place",
      },
      {
        change: async () =>
          await pool.query("UPDATE web_search SET status = 'review'"),
        told: "not_available",
        what: "the key waits for a check",
      },
      {
        change: async (d) => {
          await changes(d, "Never mind the plans");
        },
        told: "changed or deleted",
        what: "the message is edited",
      },
      {
        change: async () => {
          await allow(["example.org"]);
        },
        told: "destination_not_allowed",
        what: "the team leaves the service out",
      },
      {
        change: async (d) => {
          await changes(d);
        },
        ends: "cancelled",
        what: "the message is deleted",
      },
      {
        change: async (d) => {
          const { reply } = await d.last();
          await d.replies.cancel(d.actor, reply?.id ?? "");
        },
        ends: "cancelled",
        what: "the answer is stopped",
      },
    ])(
      "sends nothing once $what, with the connection open already",
      async ({ change, ends = "done", told }) => {
        const d = await setup([search("team plans"), says("I didn't.")]);
        let opened = 0;
        service.opened = async () => {
          opened += 1;
          await change(d);
        };
        const { reply, said } = await d.ask("What do team plans cost?");
        // It was on its way: only the last look held it.
        expect(opened).toBe(1);
        expect(searches(service)).toStrictEqual([]);
        expect(reply?.status).toBe(ends);
        expect(d.sent).toHaveLength(told === undefined ? 1 : 2);
        expect(came(d.sent.at(-1))).toContain(told ?? "");
        expect(said?.searches ?? null).toBeNull();
        const { rows } = await pool.query(
          `SELECT 1 FROM activity WHERE target = $1 AND kind = 'web.search'
           UNION ALL SELECT 1 FROM agent_replies WHERE agent_id = $1 AND web_searches IS NOT NULL`,
          [d.agent.id]
        );
        expect(rows).toStrictEqual([]);
      },
      60_000
    );

    it.each([
      { how: "edit", late: false },
      { how: "remove", late: false },
      { how: "edit", late: true },
      { how: "remove", late: true },
    ] as const)(
      "searches nothing once somebody's message it read is changed ($how, connection open: $late)",
      async ({ how, late }) => {
        const d = await setup([]);
        const colleague = await withColleague(d);
        const messageId = await colleague.write("The launch costs 4417");
        const change = async (): Promise<void> => {
          await colleague[how](messageId);
        };
        const asks = search("launch for 4417");
        d.next([late ? asks : during(change, asks), says("I didn't.")]);
        service.opened = late ? change : undefined;
        const { said } = await d.ask(
          `@${d.handle} what do they cost?`,
          {},
          closed
        );
        expect(JSON.stringify(d.sent[0]?.input)).toContain("4417");
        expect(came(d.sent.at(-1))).toContain("changed or deleted");
        expect(searches(service)).toStrictEqual([]);
        expect(said).toMatchObject({ searches: null, text: "I didn't." });
      },
      60_000
    );

    it.each([
      { limits: { contextMessages: 2 }, room: "2 messages" },
      { limits: { context: 200 }, room: "200 characters" },
    ])(
      "searches when what changed is not what it read, with room for $room",
      async ({ limits }) => {
        const d = await setup([], { limits });
        const colleague = await withColleague(d);
        const [far, near] = [
          await colleague.write(`The launch costs 4417${"!".repeat(200)}`),
          await colleague.write("The plans cost 4417"),
        ];
        // Changed before it read them, too far back for it to read, or written after the question.
        await colleague.edit(near);
        d.next([
          during(async () => {
            await colleague.edit(far);
            await colleague.remove(await colleague.write("Something else"));
          }, search("team plans")),
          says("Ten a month."),
        ]);
        const { said } = await d.ask(
          `@${d.handle} what do team plans cost?`,
          {},
          closed
        );
        expect(JSON.stringify(d.sent[0]?.input)).toContain("Never mind that");
        expect(JSON.stringify(d.sent)).not.toContain("4417");
        expect(said?.searches).toStrictEqual(["team plans"]);
      },
      60_000
    );

    it("takes the key out of what comes back, and leaves out an address with it", async () => {
      service.results = () => [
        result(`https://example.com/plans?key=${KEY}`),
        {
          highlights: [`Asked with ${KEY}`],
          text: `Ten a month, says ${KEY}`,
          title: `Plans ${KEY}`,
          url: PRICES,
        },
      ];
      const d = await setup([
        search("team plans"),
        open(1, 2),
        says("Ten a month."),
      ]);
      const { said } = await d.ask("What do team plans cost?");
      expect(came(d.sent[1])).toContain("Asked with [removed]");
      expect(came(d.sent[1])).toContain("Plans [removed]");
      expect(came(d.sent[2])).toContain("Ten a month, says [removed]");
      expect(came(d.sent[2])).toContain("no_such_result");
      expect(said?.pages).toStrictEqual([PRICES]);
      expect(JSON.stringify(d.sent)).not.toContain(KEY);
    }, 60_000);

    it("leaves no search from before the history limit in what a page opens with", async () => {
      const d = await setup([search("cheapest 4417"), says("Ten a month.")]);
      await withColleague(d);
      const { said } = await d.ask(
        `@${d.handle} what do they cost?`,
        {},
        closed
      );
      expect(said?.searches).toStrictEqual(["cheapest 4417"]);
      // All the database answers while the page of one of them opens.
      const opens = async (id: string): Promise<string> => {
        const asks = vi.spyOn(Client.prototype, "query");
        try {
          await openingFor(pool, { id });
          const got = await Promise.all(
            asks.mock.results.map((r) => r.value as unknown)
          );
          return JSON.stringify(
            got.map((r) =>
              typeof r === "object" && r !== null && "rows" in r ? r.rows : []
            )
          );
        } finally {
          asks.mockRestore();
        }
      };
      await expect(opens(d.actor)).resolves.toContain("cheapest 4417");
      await pool.query("UPDATE messages SET at = 1 WHERE id = $1", [said?.id]);
      await expect(opens(d.actor)).resolves.not.toContain("cheapest 4417");
      // Before it, a channel is the owner's.
      await expect(opens(owner)).resolves.toContain("cheapest 4417");
    }, 60_000);

    it("forgets the search with the message it was for, and an edit takes no result away", async () => {
      const d = await setup([
        calls(
          ["web_read", { url: PRICES }],
          ["web_search", { query: "plans" }]
        ),
        open(1),
        says("Ten a month."),
      ]);
      const { reply, said } = await d.ask(`Compare ${PRICES} with others`);
      expect(said).toMatchObject({
        pages: [PRICES, PLANS],
        searches: ["plans"],
      });
      const edits = new PostgresMessageEdits(pool, d.chat, vi.fn<() => void>());
      const messageId = reply?.request ?? "";
      await edits.edit(
        d.actor,
        { messageId, text: "Compare them" },
        Date.now()
      );
      const edited = await d.last();
      expect(edited.said).toMatchObject({
        pages: [PLANS],
        searches: ["plans"],
      });
      // The pages already open hear the same.
      await d.chat.idle();
      const told = d.heard.flatMap(({ event }) =>
        event.type === "message_changed" && event.message.id === edited.said?.id
          ? [event.message]
          : []
      );
      expect(told).toMatchObject([
        { webPages: [PLANS], webSearches: ["plans"] },
      ]);
      await edits.delete(d.actor, { messageId }, Date.now());
      const deleted = await d.last();
      expect(deleted.said).toMatchObject({
        pages: null,
        searches: null,
      });
      // Nor does the answer keep what the message no longer shows.
      const { rows } = await pool.query(
        "SELECT web_searches FROM agent_replies WHERE id = $1",
        [reply?.id]
      );
      expect(rows).toStrictEqual([{ web_searches: null }]);
    }, 60_000);
  }
);
