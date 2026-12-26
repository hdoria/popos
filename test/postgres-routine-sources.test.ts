// What a routine says it can look up by itself (docs/postgres-routines.md, "What a run looks up"), on a real queue and
// PostgreSQL: the same as its next run on the clock is offered, only to whoever sees the routine, and a service's name
// only to whoever already reads it. The provider is the test's own and keeps what it was sent.
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";

import type { AgentService, ReplyRequest } from "../src/core/ai/service";
import { PostgresAdministration } from "../src/core/postgres/administration";
import { agentChat } from "../src/core/postgres/agent-chat";
import { PostgresChannels } from "../src/core/postgres/channels";
import { PostgresConnectors } from "../src/core/postgres/connectors";
import { PostgresDocuments } from "../src/core/postgres/documents";
import { PostgresPeople } from "../src/core/postgres/people";
import { PostgresRoutines } from "../src/core/postgres/routines";
import { sealer } from "../src/core/postgres/sealing";
import { PostgresSkills } from "../src/core/postgres/skills";
import { remoteFetch } from "../src/core/remote-mcp/reach";
import type { PostgresMethod } from "../src/server/postgres-chat";
import { serveRoutines } from "../src/server/postgres-routines";
import { MEMBER_DEFAULTS } from "../src/shared/administration";
import { noAccess } from "../src/shared/docs";
import { L } from "../src/shared/lang";
import type { Method } from "../src/shared/rpc";
import type { RoutineInput, RoutineSources } from "../src/shared/types";
import { fakeRemote } from "./helpers/fake-remote-mcp";
import type { FakeRemote } from "./helpers/fake-remote-mcp";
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

const { owner } = FIXTURE;
const TOKEN = "fixture-service-token-that-opens-nothing-AbC1";
const NOTHING = { kinds: [] };
const REVIEW = { kinds: [], review: true };

// The kind of source of each tool a run may be offered.
const kindOf = (tool: string): string => {
  if (tool.startsWith("service_")) {
    return "services";
  }
  if (tool.endsWith("_skill") || tool.endsWith("_skills")) {
    return "skills";
  }
  if (tool === "search_threads") {
    return "threads";
  }
  return tool.startsWith("docs_") ? "documents" : (tool.split("_")[0] ?? "");
};
// What a run was offered, said as the routine says it.
const offeredTo = (request?: ReplyRequest): RoutineSources => {
  const kinds = new Set((request?.tools ?? []).map((t) => kindOf(t.name)));
  const named = [
    ...(request?.instructions ?? "").matchAll(
      /"(?<name>[^"]+)" \(read only\)/gu
    ),
  ].map((found) => found.groups?.name ?? "");
  const order = ["wiki", "documents", "skills", "threads", "services"] as const;
  return {
    kinds: order.filter((k) => kinds.has(k)),
    ...(named.length === 0 ? {} : { services: named }),
  };
};

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "ok";
}

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "what a routine says it can look up, on PostgreSQL",
  () => {
    let root = "";
    let alpha: ProofInstallation;
    let pool: Pool;
    let admin: PostgresAdministration;
    let connectors: PostgresConnectors;
    let docs: PostgresDocuments;
    let fake: FakeRemote;
    let skills: PostgresSkills;
    let server: ReturnType<typeof agentChat>;
    let sent: ReplyRequest[] = [];
    const methods = new Map<Method, PostgresMethod>();
    let made = 0;

    beforeAll(async () => {
      root = mkdtempSync(path.join(tmpdir(), "pg-routine-sources-"));
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("An installation is needed");
      }
      alpha = first;
      pool = await startInstallation(alpha);
      admin = new PostgresAdministration(pool);
      docs = new PostgresDocuments(pool, {
        extract: async () => await Promise.resolve(""),
      });
      skills = new PostgresSkills(pool);
      fake = await fakeRemote({
        tools: [
          {
            annotations: { readOnlyHint: true },
            description: "Finds calls",
            inputSchema: { type: "object" },
            name: "find_calls",
          },
        ],
      });
      const internal = [fake.origin];
      const key = Buffer.from(alpha.secrets.serverKey, "base64");
      connectors = new PostgresConnectors(pool, {
        callback: "https://popos.example/connectors/callback",
        fetch: remoteFetch({ internal }),
        internal,
        name: "PopOS",
        sealer: sealer(key, alpha.identity.id, "connectors v1"),
      });
    }, 300_000);

    beforeEach(async () => {
      sent = [];
      const service: AgentService = {
        model: "test",
        reply: async (request) => {
          sent.push(request);
          return await Promise.resolve({
            cut: false,
            ok: true,
            text: "Done",
            tokens: 1,
          });
        },
      };
      server = agentChat(pool, {
        connectors,
        revocations: revocationsOf(alpha),
        service,
      });
      serveRoutines(
        {
          chat: server.chat,
          register: (method, answer) => {
            methods.set(method, answer);
          },
          tell: () => {},
        },
        pool
      );
      await server.replies.start();
    });

    afterEach(async () => {
      await server.replies.stop();
    });

    afterAll(async () => {
      await pool?.end();
      await fake?.close();
      if (existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      if (root !== "") {
        discardRevocations(defaultRevocations(root));
      }
    }, 120_000);

    const join = async (
      role: "admin" | "member" = "member"
    ): Promise<string> => {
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

    // What the page of this person hears, through the server's own method.
    const told = async (viewer: string, id: unknown): Promise<unknown> => {
      const answer = methods.get("routineSources");
      if (answer === undefined) {
        throw new Error("It isn't served");
      }
      return await answer({
        now: Date.now(),
        params: { id },
        person: { about: "", id: viewer, name: "", role: "member" },
      });
    };

    const agent = async (wiki: "none" | "read" = "read") => {
      const handle = `keeper-${(made += 1)}`;
      return await server.agents.create(owner, { handle, name: handle, wiki });
    };
    const channel = async (agentId: string, ...people: string[]) =>
      await new PostgresChannels(pool, server.chat).createChannel(
        { id: owner },
        { agentIds: [agentId], name: `calls-${(made += 1)}`, people }
      );
    const save = async (
      person: string,
      agentId: string,
      conversationId: string,
      scope: NonNullable<RoutineInput["scope"]> = "me",
      id?: string
    ): Promise<string> => {
      const saved = await new PostgresRoutines(pool).save(person, {
        agentId,
        conversationId,
        enabled: true,
        ...(id === undefined ? {} : { id }),
        name: "Calls",
        prompt: "Sum up the open calls",
        schedule: { days: [1], time: "09:00" },
        scope,
      });
      return saved.id;
    };
    // A folder of the team these people see and the agent reads.
    const folder = async (agentId: string, ...people: string[]) => {
      await docs.saveFolder(owner, {
        access: {
          ...noAccess(),
          agents: { [agentId]: "read" as const },
          people: Object.fromEntries(people.map((p) => [p, "view" as const])),
        },
        name: `Harbour papers ${(made += 1)}`,
        needsApproval: false,
        parentId: null,
        rule: "",
      });
    };
    const recipe = async (agentId: string) => {
      await skills.save(owner, {
        agents: [agentId],
        body: "Sort them by age.",
        description: "How calls are sorted",
        name: `sort-calls-${(made += 1)}`,
      });
    };
    const connect = async (
      name: string,
      agentId: string,
      level: "read" | "write"
    ): Promise<void> => {
      const out = await connectors.connect(owner, {
        ...(fake.auth === "none"
          ? { auth: "none" }
          : { auth: "token", token: TOKEN }),
        name,
        url: fake.url,
      });
      if (!("id" in out)) {
        throw new Error("Not connected");
      }
      await connectors.setAccess(owner, { agentId, id: out.id, level });
    };
    const discussed = async (conversation: string, person: string) => {
      const thread = `thread-${(made += 1)}`;
      await pool.query(
        `INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at, thread_id) VALUES
           ($1, $2, 'person', $3, 'The calls of last week', $4, NULL), ($5, $2, 'person', $3, 'It is settled', $4, $1)`,
        [thread, conversation, person, Date.now(), `${thread}-answer`]
      );
    };
    // What the clock does with a routine that is due, and what its first call to the provider was offered.
    const onTime = async (id: string): Promise<RoutineSources | undefined> => {
      sent = [];
      const at = Date.now();
      const { rows } = await pool.query<{ owner: string }>(
        "UPDATE routines SET next_at = $2, enabled = true WHERE id = $1 RETURNING owner",
        [id, at]
      );
      const start = await server.chat.runRoutine(
        { id: rows[0]?.owner ?? "" },
        id,
        at,
        at
      );
      await server.replies.idle();
      await server.chat.idle();
      expect(sent).toHaveLength(start === undefined ? 0 : 1);
      return start && offeredTo(sent[0]);
    };

    it("lists in a DM what its next run is offered, and no page, folder, skill or thread", async () => {
      const actor = await join();
      const { id: agentId } = await agent("none");
      const dm = await server.agents.openDm(actor, agentId);
      const id = await save(actor, agentId, dm.id);
      // Their personal folder, made the first time they look, is never a run's.
      await docs.tree(actor);
      await expect(told(actor, id)).resolves.toStrictEqual(NOTHING);
      await expect(onTime(id)).resolves.toStrictEqual(NOTHING);

      // A thread of someone else's DM with the same agent isn't one of theirs.
      const other = await server.agents.openDm(owner, agentId);
      await discussed(other.id, owner);
      await expect(told(actor, id)).resolves.toStrictEqual(NOTHING);

      await server.agents.update(owner, agentId, { wiki: "read" });
      await folder(agentId, actor);
      await recipe(agentId);
      await discussed(dm.id, actor);
      await connect(`Tracker ${made}`, agentId, "read");
      await connect(`Agenda ${made}`, agentId, "write");
      const all = {
        kinds: ["wiki", "documents", "skills", "threads", "services"],
        services: [`Agenda ${made}`, `Tracker ${made}`],
      };
      await expect(told(actor, id)).resolves.toStrictEqual(all);
      await expect(onTime(id)).resolves.toStrictEqual(all);
    }, 60_000);

    it("lists in a channel what everyone there may read, and names its services only to who reads them already", async () => {
      const writer = await join("admin");
      const reader = await join();
      const { id: agentId } = await agent();
      const room = await channel(agentId, writer, reader);
      await folder(agentId, writer, reader);
      await connect(`Ledger ${(made += 1)}`, agentId, "read");
      const all = {
        kinds: ["wiki", "documents", "services"],
        services: [`Ledger ${made}`],
      };
      const id = await save(writer, agentId, room, "channel");
      await expect(told(writer, id)).resolves.toStrictEqual(all);
      await expect(told(owner, id)).resolves.toStrictEqual(all);
      await expect(told(reader, id)).resolves.toStrictEqual({
        kinds: all.kinds,
      });
      await expect(onTime(id)).resolves.toStrictEqual(all);
      // Their own routine there runs for them: they read the name of the service it uses.
      const theirs = await save(reader, agentId, room);
      await expect(told(reader, theirs)).resolves.toStrictEqual(all);

      // One more reader, whom the folder leaves out, and who then stops seeing the agent.
      const late = await join();
      await server.chat.setChannelPeople(
        { id: owner },
        { id: room, people: [owner, writer, reader, late] }
      );
      const fewer = { ...all, kinds: ["wiki", "services"] };
      await expect(told(writer, id)).resolves.toStrictEqual(fewer);
      await expect(onTime(id)).resolves.toStrictEqual(fewer);
      await admin.setPersonAccess(owner, late, {
        agents: [],
        channels: [],
        mode: "picked",
        sectors: [],
      });
      const wiki = { kinds: ["wiki"] };
      await expect(told(writer, id)).resolves.toStrictEqual(wiki);
      await expect(onTime(id)).resolves.toStrictEqual(wiki);
      // They read the channel, and not what this agent's routine says.
      await expect(refusal(told(late, id))).resolves.toBe(
        L("core.index.thatRoutineNoLongerExists")
      );
    }, 60_000);

    it("answers only whoever sees the routine, with one refusal for the rest", async () => {
      const gone = L("core.index.thatRoutineNoLongerExists");
      const writer = await join("admin");
      const actor = await join();
      const outsider = await join();
      const { id: agentId } = await agent();
      const dm = await server.agents.openDm(actor, agentId);
      const own = await save(actor, agentId, dm.id);
      const room = await channel(agentId, writer, actor);
      const inRoom = await save(actor, agentId, room);
      const shared = await save(writer, agentId, room, "channel");
      const wiki = { kinds: ["wiki"] };
      await expect(told(actor, own)).resolves.toStrictEqual(wiki);
      await expect(told(actor, inRoom)).resolves.toStrictEqual(wiki);
      await expect(told(actor, shared)).resolves.toStrictEqual(wiki);

      // Someone else's own routine, for the owner too and wherever it posts; one of a closed channel; and none at all.
      const asked: [string, string][] = [
        [owner, own],
        [writer, own],
        [owner, inRoom],
        [writer, inRoom],
        [outsider, shared],
        [outsider, own],
        [owner, "no-such-routine"],
        [owner, ""],
      ];
      const heard = await Promise.all(
        asked.map(async ([viewer, id]) => await refusal(told(viewer, id)))
      );
      expect(heard).toStrictEqual(asked.map(() => gone));
      await expect(refusal(told("nobody", shared))).resolves.not.toBe("ok");
      await expect(refusal(told(owner, 7))).resolves.not.toBe("ok");
      // An archived agent's routine leaves the list, and this with it.
      await server.agents.archive(owner, agentId, true);
      await expect(refusal(told(actor, shared))).resolves.toBe(gone);
    }, 60_000);

    const losses = [
      {
        how: "is no longer an administrator",
        lose: async (writer: string) => {
          await admin.setBaseRole(owner, writer, "member");
        },
      },
      {
        how: "is taken out of the channel",
        lose: async (_writer: string, room: string) => {
          await server.chat.setChannelPeople(
            { id: owner },
            { id: room, people: [owner] }
          );
        },
      },
      {
        how: "is suspended",
        lose: async (writer: string) => {
          await admin.suspendPerson(owner, writer);
        },
      },
    ];

    it.each(losses)(
      "asks for a review once whoever saved it $how, until another administrator saves it",
      async ({ lose }) => {
        const writer = await join("admin");
        const { id: agentId } = await agent();
        await connect(`Desk ${(made += 1)}`, agentId, "read");
        const all = {
          kinds: ["wiki", "services"],
          services: [`Desk ${made}`],
        };
        const room = await channel(agentId, writer);
        const id = await save(writer, agentId, room, "channel");
        await expect(told(owner, id)).resolves.toStrictEqual(all);
        await lose(writer, room);
        await expect(told(owner, id)).resolves.toStrictEqual(REVIEW);
        // The clock runs nothing for them either: it pauses the routine, or finds nobody to run it for.
        await refusal(onTime(id));
        expect(sent).toStrictEqual([]);
        await expect(told(owner, id)).resolves.toStrictEqual(REVIEW);
        await save(owner, agentId, room, "channel", id);
        await expect(told(owner, id)).resolves.toStrictEqual(all);
      },
      60_000
    );

    it("says that a person's own can't run once they may not call the agent", async () => {
      const actor = await join();
      const { id: agentId } = await agent();
      const dm = await server.agents.openDm(actor, agentId);
      const id = await save(actor, agentId, dm.id);
      await admin.setMemberPermissions(owner, []);
      try {
        await expect(told(actor, id)).resolves.toStrictEqual(REVIEW);
        await expect(onTime(id)).resolves.toBeUndefined();
      } finally {
        await admin.setMemberPermissions(owner, [...MEMBER_DEFAULTS]);
      }
    }, 60_000);

    it("leaves out a service whose address the team doesn't let agents reach", async () => {
      const { id: agentId } = await agent();
      await connect(`Files ${(made += 1)}`, agentId, "read");
      const all = { kinds: ["wiki", "services"], services: [`Files ${made}`] };
      const room = await channel(agentId);
      const id = await save(owner, agentId, room, "channel");
      const only = async (restricted: boolean): Promise<void> => {
        const { destinations } = await connectors.list(owner);
        await connectors.setDestinations(owner, {
          domains: restricted ? ["example.com"] : [],
          restricted,
          revision: destinations.revision,
        });
      };
      await expect(told(owner, id)).resolves.toStrictEqual(all);
      await only(true);
      try {
        await expect(told(owner, id)).resolves.toStrictEqual({
          kinds: ["wiki"],
        });
      } finally {
        await only(false);
      }
    }, 60_000);

    it("leaves out a service that has nothing to read, whatever else it does", async () => {
      const { id: agentId } = await agent();
      const room = await channel(agentId);
      const id = await save(owner, agentId, room, "channel");
      const { tools } = fake;
      fake.tools = [
        {
          description: "Opens a call",
          inputSchema: { type: "object" },
          name: "open_call",
        },
      ];
      try {
        await connect(`Forms ${(made += 1)}`, agentId, "write");
      } finally {
        fake.tools = tools;
      }
      await expect(told(owner, id)).resolves.toStrictEqual({ kinds: ["wiki"] });
      await connect(`Phones ${(made += 1)}`, agentId, "read");
      await expect(told(owner, id)).resolves.toStrictEqual({
        kinds: ["wiki", "services"],
        services: [`Phones ${made}`],
      });
    }, 60_000);

    it("leaves out a service that waits for a new sign-in, until someone signs in again", async () => {
      const { id: agentId } = await agent();
      const room = await channel(agentId);
      const id = await save(owner, agentId, room, "channel");
      const name = `Tickets ${(made += 1)}`;
      const all = { kinds: ["wiki", "services"], services: [name] };
      const wiki = { kinds: ["wiki"] };
      const { auth } = fake;
      try {
        fake.auth = { token: TOKEN };
        await connect(name, agentId, "read");
        await expect(told(owner, id)).resolves.toStrictEqual(all);
        await expect(onTime(id)).resolves.toStrictEqual(all);

        // The service stops taking the token, and the server hears it as it reads the tools again.
        fake.auth = { token: `${TOKEN}-renewed` };
        const ticketing = async () => {
          const { connections } = await connectors.list(owner);
          return connections.find((c) => c.name === name);
        };
        const connector = await ticketing();
        await refusal(connectors.check(owner, connector?.id));
        await expect(ticketing()).resolves.toMatchObject({ state: "signin" });
        await expect(told(owner, id)).resolves.toStrictEqual(wiki);
        await expect(onTime(id)).resolves.toStrictEqual(wiki);

        await connectors.reconnect(owner, {
          id: connector?.id,
          token: `${TOKEN}-renewed`,
        });
        await expect(told(owner, id)).resolves.toStrictEqual(all);
        await expect(onTime(id)).resolves.toStrictEqual(all);
      } finally {
        fake.auth = auth;
      }
    }, 60_000);

    it("waits for nobody who is changing the routine or its channel", async () => {
      const { id: agentId } = await agent();
      const room = await channel(agentId);
      const id = await save(owner, agentId, room, "channel");
      await connect(`Board ${(made += 1)}`, agentId, "read");
      const other = await pool.connect();
      try {
        await other.query("BEGIN");
        await other.query("SELECT 1 FROM routines WHERE id = $1 FOR UPDATE", [
          id,
        ]);
        await other.query(
          "SELECT 1 FROM conversations WHERE id = $1 FOR UPDATE",
          [room]
        );
        await expect(told(owner, id)).resolves.toStrictEqual({
          kinds: ["wiki", "services"],
          services: [`Board ${made}`],
        });
      } finally {
        await other.query("ROLLBACK");
        other.release();
      }
    }, 20_000);
  }
);
