// A source that a routine's runs used and that went (docs/postgres-routines.md, "A source that went"), on a real queue
// and PostgreSQL: whoever saved the routine hears it once, in their own conversation with the agent, and nobody else
// sees that anything changed. The provider is the test's own: it does what each step says.
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";

import type {
  AgentService,
  ReplyOutcome,
  ReplyRequest,
} from "../src/core/ai/service";
import { PostgresAdministration } from "../src/core/postgres/administration";
import { agentChat } from "../src/core/postgres/agent-chat";
import { PostgresChannels } from "../src/core/postgres/channels";
import type { ChatDelivery } from "../src/core/postgres/chat";
import { PostgresConnectors } from "../src/core/postgres/connectors";
import { PostgresDocuments } from "../src/core/postgres/documents";
import { openingFor } from "../src/core/postgres/opening";
import { PostgresPeople } from "../src/core/postgres/people";
import { PostgresRoutines } from "../src/core/postgres/routines";
import { sealer } from "../src/core/postgres/sealing";
import { PostgresWiki } from "../src/core/postgres/wiki";
import { remoteFetch } from "../src/core/remote-mcp/reach";
import { MEMBER_DEFAULTS } from "../src/shared/administration";
import { noAccess } from "../src/shared/docs";
import { L } from "../src/shared/lang";
import { noNewsPhrase } from "../src/shared/routine-news";
import type { Message, RoutineInput } from "../src/shared/types";
import { fakeRemote, text as said } from "./helpers/fake-remote-mcp";
import type { FakeRemote } from "./helpers/fake-remote-mcp";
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

const { owner } = FIXTURE;
const PAGE = "Open calls";
const NAME = "Calls of the day";
const PROMPT = "Say which calls opened since the last time";
const READ = {
  annotations: { readOnlyHint: true },
  description: "Finds issues",
  inputSchema: { properties: { q: { type: "string" } }, type: "object" },
  name: "find_issues",
};
const NOTE = L("shared.routineNews.lostSource", {
  name: NAME,
  noNewsPhrase: noNewsPhrase(),
});

const quiet: Step = () => ({
  cut: false,
  ok: true,
  text: "Nothing new.",
  tokens: 7,
});
const say =
  (text: string): Step =>
  () => ({ cut: false, ok: true, text, tokens: 7 });
let asked = 0;
const lookup =
  (name: string, args: Record<string, string | null>): Step =>
  () => ({
    calls: [{ arguments: JSON.stringify(args), name }],
    continuation: { callIds: [`call_${(asked += 1)}`], items: [] },
    cut: false,
    ok: true,
    text: "",
    tokens: 10,
  });
const page = lookup("wiki_read", { page: PAGE });
const files = (query: string): Step =>
  lookup("docs_search", { folder: null, query });
const issues = lookup("service_read", {
  arguments: JSON.stringify({ q: "pear" }),
  service: "Tracker",
  tool: READ.name,
});

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "a source that a routine used and that went, on PostgreSQL",
  () => {
    let root = "";
    let alpha: ProofInstallation;
    let pool: Pool;
    let admin: PostgresAdministration;
    let docs: PostgresDocuments;
    let routines: PostgresRoutines;
    let remote: FakeRemote;
    let connectors: PostgresConnectors;
    let server: ReturnType<typeof agentChat> | undefined;
    let made = 0;

    beforeAll(async () => {
      root = mkdtempSync(path.join(tmpdir(), "pg-routine-lost-"));
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("An installation is needed");
      }
      alpha = first;
      pool = await startInstallation(alpha);
      admin = new PostgresAdministration(pool);
      docs = new PostgresDocuments(pool, {
        extract: async (_name, bytes) => await Promise.resolve(String(bytes)),
      });
      routines = new PostgresRoutines(pool);
      await new PostgresWiki(pool).save(owner, {
        body: "seven calls wait",
        kind: "Project",
        title: PAGE,
      });
      remote = await fakeRemote({ tools: [READ] });
      remote.answers[READ.name] = () => said("One pear is open");
    }, 300_000);

    beforeEach(() => {
      const internal = [remote.origin];
      const key = Buffer.from(alpha.secrets.serverKey, "base64");
      connectors = new PostgresConnectors(pool, {
        callback: "https://popos.example/connectors/callback",
        fetch: remoteFetch({ internal }),
        internal,
        name: "PopOS",
        sealer: sealer(key, alpha.identity.id, "connectors v1"),
      });
    });

    afterEach(async () => {
      await server?.replies.stop();
      await pool.query("DELETE FROM connectors");
    });

    afterAll(async () => {
      await remote?.close();
      await pool?.end();
      if (existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      if (root !== "") {
        discardRevocations(defaultRevocations(root));
      }
    }, 120_000);

    const join = async (role: "admin" | "member"): Promise<string> => {
      const { code } = await admin.createInvite(owner, { role });
      const joined = await new PostgresPeople(pool).join(
        code,
        `Person ${(made += 1)}`
      );
      if ("error" in joined) {
        throw new Error(joined.error);
      }
      return joined.person.id;
    };

    // An agent that reads the wiki, what each page heard, and how a routine of that agent runs to its end.
    const setup = async () => {
      const heard: ChatDelivery[] = [];
      const steps: Step[] = [];
      const service: AgentService = {
        model: "test",
        reply: async (request) => {
          const step = steps.shift();
          if (step === undefined) {
            throw new Error("One call more than expected");
          }
          return await step(request);
        },
      };
      server = agentChat(pool, {
        connectors,
        deliver: (out) => {
          heard.push(...out);
        },
        revocations: revocationsOf(alpha),
        service,
      });
      const { agents, chat, replies } = server;
      await replies.start();
      const handle = `keeper-${(made += 1)}`;
      const agent = await agents.create(owner, {
        handle,
        name: handle,
        wiki: "read",
      });
      const wiki = async (to: "none" | "read"): Promise<void> => {
        await agents.update(owner, agent.id, { wiki: to });
      };
      const save = async (
        person: string,
        conversationId: string,
        over: Partial<RoutineInput> = {}
      ) =>
        await routines.save(person, {
          agentId: agent.id,
          conversationId,
          enabled: true,
          name: NAME,
          prompt: PROMPT,
          schedule: { days: [1], time: "09:00" },
          scope: "me",
          ...over,
        });
      const settled = async (): Promise<void> => {
        await replies.idle();
        await chat.idle();
      };
      // What became of the request: "quiet", or what the agent said there.
      const ended = async (start: Message | undefined): Promise<string> => {
        const { rows } = await pool.query<{
          status: string;
          text: string | null;
        }>(
          `SELECT r.status, m.text FROM agent_replies r LEFT JOIN messages m ON m.id = r.answer_id
            WHERE r.request_id = $1`,
          [start?.id]
        );
        const [row] = rows;
        return row?.status === "done"
          ? (row.text ?? "quiet")
          : `${row?.status}`;
      };
      const run = async (
        person: string,
        id: string,
        ...todo: Step[]
      ): Promise<string> => {
        steps.splice(0, steps.length, ...todo);
        const start = await chat.runRoutine({ id: person }, id);
        await settled();
        return await ended(start);
      };
      // What the agent told this person in private that answers nothing, oldest first.
      const notes = async (person: string): Promise<string[]> => {
        const { rows } = await pool.query<{ text: string }>(
          `SELECT m.text FROM messages m JOIN conversations c ON c.id = m.conversation_id
            WHERE c.kind = 'dm' AND c.owner = $1 AND c.name = $2 AND m.author_kind = 'agent'
              AND NOT EXISTS (SELECT 1 FROM agent_replies r WHERE r.answer_id = m.id)
            ORDER BY m.seq`,
          [person, agent.id]
        );
        return rows.map(({ text }) => text);
      };
      // Someone who joined with a routine of theirs in their conversation with the agent.
      const personal = async (prompt = PROMPT) => {
        const person = await join("member");
        const { id: dm } = await agents.openDm(person, agent.id);
        const routine = await save(person, dm, { prompt });
        return { dm, person, routine: routine.id };
      };
      const channel = async (...people: string[]): Promise<string> =>
        await new PostgresChannels(pool, chat).createChannel(
          { id: owner },
          { agentIds: [agent.id], name: `calls-${(made += 1)}`, people }
        );
      const seat = async (id: string, ...people: string[]): Promise<void> => {
        await chat.setChannelPeople(
          { id: owner },
          { id, people: [owner, ...people] }
        );
      };
      // A folder of the team that these people see and the agent reads, with one file.
      const folder = async (text: string, ...people: string[]) => {
        const { value } = await docs.saveFolder(owner, {
          access: {
            ...noAccess(),
            agents: { [agent.id]: "read" as const },
            people: Object.fromEntries(people.map((p) => [p, "view" as const])),
          },
          name: `Harbour ${(made += 1)}`,
          needsApproval: false,
          parentId: null,
          rule: "",
        });
        await docs.add(owner, {
          data: Buffer.from(text).toString("base64"),
          folderId: value.id,
          name: "calls.txt",
        });
        return value;
      };
      const hide = async ({ id, name }: { id: string; name: string }) => {
        await docs.saveFolder(owner, {
          access: noAccess(),
          id,
          name,
          needsApproval: false,
          parentId: null,
          rule: "",
        });
      };
      // The service, connected, and what the agent may do there.
      const tracker = async () => {
        const out = await connectors.connect(owner, {
          auth: "none",
          name: "Tracker",
          url: remote.url,
        });
        if (!("id" in out)) {
          throw new Error("Not connected");
        }
        const grant = async (level: "none" | "read"): Promise<void> => {
          await connectors.setAccess(owner, {
            agentId: agent.id,
            id: out.id,
            level,
          });
        };
        await grant("read");
        return { grant, id: out.id };
      };
      return {
        agent,
        agents,
        channel,
        chat,
        ended,
        folder,
        heard,
        hide,
        notes,
        personal,
        replies,
        run,
        save,
        seat,
        settled,
        steps,
        tracker,
        wiki,
      };
    };
    const kept = async (routine: string) => {
      const { rows } = await pool.query<{ kind: string; source_id: string }>(
        "SELECT kind, source_id FROM routine_used_sources WHERE routine_id = $1 ORDER BY kind, source_id",
        [routine]
      );
      return rows;
    };

    it("tells whoever saved it once that the wiki went, and then ends quietly again", async () => {
      const d = await setup();
      const { dm, person, routine } = await d.personal();
      await expect(d.run(person, routine, page, quiet)).resolves.toBe("quiet");
      await expect(d.notes(person)).resolves.toStrictEqual([]);

      await d.wiki("none");
      d.heard.length = 0;
      await expect(d.run(person, routine, quiet)).resolves.toBe("quiet");
      await expect(d.notes(person)).resolves.toStrictEqual([NOTE]);
      // It counts as unread, only for them.
      const news = d.heard.filter(
        ({ event }) => event.type === "message" && event.message.text === NOTE
      );
      expect(news.map(({ to }) => to)).toStrictEqual([person]);
      const { conversations } = await openingFor(pool, { id: person });
      expect(conversations.find((c) => c.id === dm)).toMatchObject({
        unread: 1,
      });

      await expect(d.run(person, routine, quiet)).resolves.toBe("quiet");
      await expect(d.notes(person)).resolves.toStrictEqual([NOTE]);
    }, 60_000);

    it("tells them when a service was taken from the agent, or deleted, that a run had read", async () => {
      const d = await setup();
      const { grant, id } = await d.tracker();
      const first = await d.personal();
      const second = await d.personal();
      for (const { person, routine } of [first, second]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one run after the other
        await expect(d.run(person, routine, issues, quiet)).resolves.toBe(
          "quiet"
        );
      }
      await grant("none");
      await expect(d.run(first.person, first.routine, quiet)).resolves.toBe(
        "quiet"
      );
      await expect(d.notes(first.person)).resolves.toStrictEqual([NOTE]);

      // Given back before the other one runs: nothing went, for that one.
      await grant("read");
      await expect(
        d.run(second.person, second.routine, issues, quiet)
      ).resolves.toBe("quiet");
      await expect(d.notes(second.person)).resolves.toStrictEqual([]);
      await connectors.remove(owner, id);
      await d.run(second.person, second.routine, quiet);
      await expect(d.notes(second.person)).resolves.toStrictEqual([NOTE]);
    }, 60_000);

    it("tells only whoever saved it that a folder no longer counts in the channel, and never what it is", async () => {
      const d = await setup();
      const reader = await join("member");
      const channel = await d.channel(reader);
      const folder = await d.folder("violet calls", owner, reader);
      const { id } = await d.save(owner, channel, { scope: "channel" });
      await routines.watch(reader, id, true);
      await expect(d.run(owner, id, files("violet"), quiet)).resolves.toBe(
        "quiet"
      );

      // Someone who can't read the folder comes in.
      const late = await join("member");
      await d.seat(channel, reader, late);
      d.heard.length = 0;
      await expect(d.run(owner, id, quiet)).resolves.toBe("quiet");
      await expect(d.notes(owner)).resolves.toStrictEqual([NOTE]);
      expect(NOTE).not.toContain(folder.name);
      const about = d.heard.filter(({ event }) =>
        JSON.stringify(event).includes(NOTE.slice(0, 40))
      );
      expect(new Set(about.map(({ to }) => to))).toStrictEqual(
        new Set([owner])
      );
      // In the channel this run is as any other with nothing new, for whoever came in and for whoever was there.
      const { rows } = await pool.query<{ author_kind: string }>(
        "SELECT author_kind FROM messages WHERE conversation_id = $1 AND author_kind <> 'system'",
        [channel]
      );
      expect(rows).toStrictEqual([
        { author_kind: "routine" },
        { author_kind: "routine" },
      ]);
      for (const person of [reader, late]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one page after the other
        const opening = await openingFor(pool, { id: person });
        expect(JSON.stringify(opening)).not.toContain(folder.id);
        expect(
          opening.messages
            .filter((m) => m.author.kind === "routine")
            .map((m) => m.noNews)
            .at(-1)
        ).toBeTruthy();
        // oxlint-disable-next-line eslint/no-await-in-loop -- one page after the other
        await expect(d.notes(person)).resolves.toStrictEqual([]);
      }
      await expect(d.run(owner, id, quiet)).resolves.toBe("quiet");
      await expect(d.notes(owner)).resolves.toStrictEqual([NOTE]);

      // They leave, a run reads the folder again, and someone else comes in: that is another time.
      await d.seat(channel, reader);
      await d.run(owner, id, files("violet"), quiet);
      await d.seat(channel, reader, late);
      await d.run(owner, id, quiet);
      await expect(d.notes(owner)).resolves.toStrictEqual([NOTE, NOTE]);
    }, 60_000);

    it("tells whoever saved it, not whoever ran it, and whatever the run came to", async () => {
      const d = await setup();
      const writer = await join("admin");
      const channel = await d.channel(writer);
      const { id } = await d.save(writer, channel, { scope: "channel" });
      await d.run(writer, id, page, quiet);
      await d.wiki("none");
      await expect(d.run(owner, id, say("Two calls opened"))).resolves.toBe(
        "Two calls opened"
      );
      await expect(d.notes(owner)).resolves.toStrictEqual([]);
      await expect(d.notes(writer)).resolves.toStrictEqual([NOTE]);

      await d.wiki("read");
      await d.run(writer, id, page, quiet);
      await d.wiki("none");
      await expect(
        d.run(writer, id, () => ({ ok: false, reason: "unavailable" }))
      ).resolves.toBe("failed");
      await expect(d.notes(writer)).resolves.toStrictEqual([NOTE, NOTE]);
    }, 60_000);

    it("says nothing of a source that no run used, only saw listed, or that nothing was kept of", async () => {
      const d = await setup();
      const { grant } = await d.tracker();
      const { person, routine } = await d.personal();
      const folder = await d.folder("violet calls", person);
      const tools = lookup("service_tools", { query: "", service: "Tracker" });
      await expect(d.run(person, routine, tools, quiet)).resolves.toBe("quiet");
      await expect(
        d.run(person, routine, files("nowhere to be found"), quiet)
      ).resolves.toBe("quiet");
      // A list of documents brings the names of those in every folder.
      const listing = lookup("docs_list", { folder: null });
      await expect(d.run(person, routine, listing, quiet)).resolves.toBe(
        "quiet"
      );
      await expect(kept(routine)).resolves.toStrictEqual([]);
      await grant("none");
      await d.hide(folder);
      await d.wiki("none");
      await expect(d.run(person, routine, quiet)).resolves.toBe("quiet");
      await expect(d.notes(person)).resolves.toStrictEqual([]);

      // One that read the wiki before anything was kept, as every routine from before this.
      await d.wiki("read");
      await d.run(person, routine, page, quiet);
      await pool.query("DELETE FROM routine_used_sources");
      await d.wiki("none");
      await d.run(person, routine, quiet);
      await expect(d.notes(person)).resolves.toStrictEqual([]);
    }, 60_000);

    it("keeps which sources the runs used and nothing of what they said", async () => {
      const d = await setup();
      const { id: service } = await d.tracker();
      const { person, routine } = await d.personal();
      const folder = await d.folder("violet calls", person);
      await d.run(person, routine, page, quiet);
      await d.run(person, routine, page, files("violet"), quiet);
      await d.run(person, routine, issues, quiet);
      await expect(kept(routine)).resolves.toStrictEqual([
        { kind: "folder", source_id: folder.id },
        { kind: "service", source_id: service },
        { kind: "wiki", source_id: "" },
      ]);
      const { rows } = await pool.query("SELECT * FROM routine_used_sources");
      expect(JSON.stringify(rows)).not.toMatch(/violet|calls|pear|Tracker/u);
      await routines.remove(person, routine);
      await expect(kept(routine)).resolves.toStrictEqual([]);
    }, 60_000);

    it("says it once, and not how many, when several went or two runs find it out together", async () => {
      const d = await setup();
      const { grant } = await d.tracker();
      const { person, routine } = await d.personal();
      await d.run(person, routine, page, quiet);
      await d.run(person, routine, issues, quiet);
      await grant("none");
      await d.wiki("none");
      d.steps.push(quiet, quiet);
      const [one, other] = await Promise.all([
        d.chat.runRoutine({ id: person }, routine),
        d.chat.runRoutine({ id: person }, routine),
      ]);
      await d.settled();
      await expect(d.ended(one)).resolves.toBe("quiet");
      await expect(d.ended(other)).resolves.toBe("quiet");
      await expect(d.notes(person)).resolves.toStrictEqual([NOTE]);
      await expect(kept(routine)).resolves.toStrictEqual([]);
    }, 60_000);

    it("forgets what the runs used once the routine asks something else, and not with only another name", async () => {
      const d = await setup();
      const { dm, person, routine } = await d.personal();
      await d.run(person, routine, page, quiet);
      await d.save(person, dm, { id: routine, name: "Another name" });
      await expect(kept(routine)).resolves.toHaveLength(1);
      // Nor does turning it off and on again.
      await d.save(person, dm, { enabled: false, id: routine });
      await d.save(person, dm, { id: routine });
      await expect(kept(routine)).resolves.toHaveLength(1);
      await d.wiki("none");
      await d.save(person, dm, { id: routine, prompt: "Say good morning" });
      await expect(kept(routine)).resolves.toStrictEqual([]);
      await d.run(person, routine, quiet);
      await expect(d.notes(person)).resolves.toStrictEqual([]);
    }, 60_000);

    it("says nothing to who saved it since, who may never have known of the source", async () => {
      const d = await setup();
      const writer = await join("admin");
      const channel = await d.channel(writer);
      const { id } = await d.save(writer, channel, { scope: "channel" });
      await d.run(writer, id, page, quiet);
      await d.wiki("none");
      await d.save(owner, channel, { id, scope: "channel" });
      await d.run(owner, id, quiet);
      await expect(d.notes(owner)).resolves.toStrictEqual([]);
      await expect(d.notes(writer)).resolves.toStrictEqual([]);
    }, 60_000);

    it("waits while whoever saved it can't run it, or can't be told, and tells them after", async () => {
      const d = await setup();
      const writer = await join("admin");
      const channel = await d.channel(writer);
      const { id } = await d.save(writer, channel, { scope: "channel" });
      await d.run(writer, id, page, quiet);
      await d.wiki("none");
      await admin.setBaseRole(owner, writer, "member");
      await d.run(owner, id, quiet);
      await expect(d.notes(writer)).resolves.toStrictEqual([]);
      await expect(kept(id)).resolves.toHaveLength(1);

      // The database refuses the note: the run still ends as it did, and the next one tells.
      await admin.setBaseRole(owner, writer, "admin");
      const sql = new Pool(connection(alpha, "admin"));
      await sql.query(
        `CREATE FUNCTION no_note() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
           IF NEW.author_kind = 'agent' THEN RAISE EXCEPTION 'no'; END IF; RETURN NEW; END $$`
      );
      await sql.query(
        "CREATE TRIGGER no_note BEFORE INSERT ON messages FOR EACH ROW EXECUTE FUNCTION no_note()"
      );
      try {
        await expect(d.run(owner, id, quiet)).resolves.toBe("quiet");
      } finally {
        await sql.query("DROP TRIGGER no_note ON messages");
        await sql.query("DROP FUNCTION no_note()");
        await sql.end();
      }
      await expect(d.notes(writer)).resolves.toStrictEqual([]);
      await expect(d.run(owner, id, quiet)).resolves.toBe("quiet");
      await expect(d.notes(writer)).resolves.toStrictEqual([NOTE]);
    }, 60_000);

    it("writes nothing once every agent is paused, and tells them after", async () => {
      const d = await setup();
      const { person, routine } = await d.personal();
      await d.run(person, routine, page, quiet);
      await d.wiki("none");
      const paused: Step = async (request) => {
        await d.replies.pause(owner, true);
        return await quiet(request);
      };
      try {
        await expect(d.run(person, routine, paused)).resolves.toBe("cancelled");
        await expect(d.notes(person)).resolves.toStrictEqual([]);
      } finally {
        await d.replies.pause(owner, false);
      }
      await expect(d.run(person, routine, quiet)).resolves.toBe("quiet");
      await expect(d.notes(person)).resolves.toStrictEqual([NOTE]);
    }, 60_000);

    it("waits while they may not talk to agents in private, and changes nothing in the channel", async () => {
      const d = await setup();
      const person = await join("member");
      const channel = await d.channel(person);
      const { id } = await d.save(person, channel);
      await d.run(person, id, page, quiet);
      await d.wiki("none");
      await admin.setMemberPermissions(
        owner,
        MEMBER_DEFAULTS.filter((held) => held !== "dm_agents")
      );
      try {
        await expect(d.run(person, id, quiet)).resolves.toBe("quiet");
        await expect(d.notes(person)).resolves.toStrictEqual([]);
      } finally {
        await admin.setMemberPermissions(owner, [...MEMBER_DEFAULTS]);
      }
      // Their first conversation with this agent opens with it.
      d.heard.length = 0;
      await expect(d.run(person, id, quiet)).resolves.toBe("quiet");
      await expect(d.notes(person)).resolves.toStrictEqual([NOTE]);
      const opened = d.heard.filter(
        ({ event }) =>
          event.type === "conversation" && event.conversation.kind === "dm"
      );
      expect(new Set(opened.map(({ to }) => to))).toStrictEqual(
        new Set([person])
      );
      const { rows } = await pool.query<{ author_kind: string }>(
        "SELECT DISTINCT author_kind FROM messages WHERE conversation_id = $1",
        [channel]
      );
      expect(rows).toStrictEqual([{ author_kind: "routine" }]);
    }, 60_000);
  }
);
