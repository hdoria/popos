// The room a routine takes among the answers an installation writes at once (docs/postgres-routines.md, "Its place among
// the answers"), on a real queue and PostgreSQL: runs never keep a person's message from being answered, and none of them
// is lost for it. The provider is the test's own: it holds every request that says so until the test lets it answer.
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
  vi,
} from "vitest";

import type { AgentService } from "../src/core/ai/service";
import { PostgresAdministration } from "../src/core/postgres/administration";
import { agentChat } from "../src/core/postgres/agent-chat";
import { PostgresChannels } from "../src/core/postgres/channels";
import { PostgresPeople } from "../src/core/postgres/people";
import { PostgresRoutines } from "../src/core/postgres/routines";
import {
  AGENT_LIMITS,
  REFUSALS,
  routineFailureNote,
} from "../src/shared/agents";
import type { Agent, Message } from "../src/shared/types";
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
const { pendingPerPerson, routines: ROUTINES } = AGENT_LIMITS;
const HELD = "Take your time";
const SOON = { timeout: 10_000 };

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "the room routines take, on PostgreSQL",
  () => {
    let root = "";
    let alpha: ProofInstallation;
    let pool: Pool;
    let routines: PostgresRoutines;
    let server: ReturnType<typeof agentChat>;
    let agent: Agent;
    let made = 0;
    // What the provider was asked and didn't answer yet.
    let waiting: (() => void)[] = [];
    let holds = true;

    const service: AgentService = {
      model: "test",
      reply: async ({ input }) => {
        const asked = input.at(-1)?.text ?? "";
        if (asked.includes("fails")) {
          return { ok: false, reason: "unavailable" };
        }
        if (holds && asked.includes(HELD)) {
          // oxlint-disable-next-line promise/avoid-new -- the test says when it answers
          await new Promise<void>((resolve) => {
            waiting.push(resolve);
          });
        }
        return { cut: false, ok: true, text: `Answer to ${asked}` };
      },
    };
    const release = (): void => {
      holds = false;
      for (const go of waiting.splice(0)) {
        go();
      }
    };
    const start = async (): Promise<void> => {
      server = agentChat(pool, { revocations: revocationsOf(alpha), service });
      await server.replies.start();
    };
    // Once the provider has at least this many requests in hand.
    const held = async (count: number): Promise<void> => {
      await vi.waitFor(() => {
        expect(waiting.length).toBeGreaterThanOrEqual(count);
      }, SOON);
    };

    beforeAll(async () => {
      root = mkdtempSync(path.join(tmpdir(), "pg-routine-room-"));
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("An installation is needed");
      }
      alpha = first;
      pool = await startInstallation(alpha);
      routines = new PostgresRoutines(pool);
    }, 300_000);

    beforeEach(async () => {
      waiting = [];
      holds = true;
      await start();
      const handle = `clerk-${(made += 1)}`;
      agent = await server.agents.create(owner, { handle, name: handle });
    });

    afterEach(async () => {
      release();
      await server?.replies.idle();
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

    // Someone new, their DM with the agent, and routines of theirs there.
    const someone = async () => {
      const { code } = await new PostgresAdministration(pool).createInvite(
        owner,
        { role: "member" }
      );
      const joined = await new PostgresPeople(pool).join(
        code,
        `Person ${(made += 1)}`
      );
      if ("error" in joined) {
        throw new Error(joined.error);
      }
      const { id } = joined.person;
      const dm = await server.agents.openDm(id, agent.id);
      const routine = async (prompt = HELD) =>
        await routines.save(id, {
          agentId: agent.id,
          conversationId: dm.id,
          enabled: true,
          name: "Calls",
          prompt,
          schedule: { days: [1], time: "09:00" },
        });
      const run = async (prompt?: string): Promise<Message | undefined> => {
        const saved = await routine(prompt);
        return await server.chat.runRoutine({ id }, saved.id);
      };
      const send = async (
        text: string,
        conversationId = dm.id
      ): Promise<Message | undefined> =>
        await server.chat.sendMessage({ id }, { conversationId, text });
      return { dm, id, routine, run, send };
    };

    // The last reply to each of these, in their order.
    const states = async (
      ...asked: (Message | undefined)[]
    ): Promise<(string | undefined)[]> => {
      const { rows } = await pool.query<{ request: string; status: string }>(
        `SELECT DISTINCT ON (request_id) request_id AS request, status FROM agent_replies
          WHERE request_id = ANY ($1) ORDER BY request_id, (parent_reply_id IS NULL)`,
        [asked.map((m) => m?.id)]
      );
      return asked.map((m) => rows.find((r) => r.request === m?.id)?.status);
    };
    const answered = async (asked: Message | undefined): Promise<void> => {
      await vi.waitFor(async () => {
        await expect(states(asked)).resolves.toStrictEqual(["done"]);
      }, SOON);
    };

    it("answers a person whose own routines take all they may", async () => {
      const ana = await someone();
      const runs = [await ana.run(), await ana.run(), await ana.run()];
      await held(ROUTINES);
      const asked = await ana.send("What is new?");
      await answered(asked);
      await expect(states(...runs)).resolves.toStrictEqual([
        "running",
        "running",
        "pending",
      ]);

      // Nor does the channel's lead leave a message of theirs aside.
      const channels = new PostgresChannels(pool, server.chat);
      const channel = await channels.createChannel(
        { id: owner },
        { agentIds: [agent.id], name: `room-${made}`, people: [ana.id] }
      );
      await channels.setChannelAnswers(
        { id: owner },
        { agentId: agent.id, answers: "lead", id: channel }
      );
      await answered(await ana.send("Does anyone know the price?", channel));

      release();
      await server.replies.idle();
      await expect(states(...runs)).resolves.toStrictEqual([
        "done",
        "done",
        "done",
      ]);
    }, 60_000);

    it("keeps places for people however many routines wait, and runs them all", async () => {
      const people = [
        await someone(),
        await someone(),
        await someone(),
        await someone(),
      ];
      const runs: (Message | undefined)[] = [];
      for (const person of people) {
        // oxlint-disable-next-line no-await-in-loop -- in the order they are asked for
        runs.push(await person.run());
      }
      await held(ROUTINES);
      const eve = await someone();
      await answered(await eve.send("What is new?"));
      await expect(states(...runs)).resolves.toStrictEqual([
        "running",
        "running",
        "pending",
        "pending",
      ]);
      // One that ends lets the next one in, and only that one.
      waiting.shift()?.();
      await vi.waitFor(async () => {
        await expect(states(...runs)).resolves.toStrictEqual([
          "done",
          "running",
          "running",
          "pending",
        ]);
      }, SOON);
      release();
      await server.replies.idle();
      await expect(states(...runs)).resolves.toStrictEqual(
        runs.map(() => "done")
      );
    }, 60_000);

    it("runs a routine whose person already waits for all the answers they may", async () => {
      const ana = await someone();
      for (let n = 0; n < pendingPerPerson; n += 1) {
        // oxlint-disable-next-line no-await-in-loop -- one message after the other
        await ana.send(`${HELD}, ${n}`);
      }
      await expect(ana.send("One more")).rejects.toThrow(REFUSALS.busy);
      await answered(await ana.run("Sum up the open calls"));
    }, 60_000);

    it("leaves one routine too many due, and runs it once another ended", async () => {
      const ana = await someone();
      await ana.run();
      await ana.run();
      await ana.run();
      const fourth = await ana.routine();
      const at = Date.now();
      await pool.query("UPDATE routines SET next_at = $2 WHERE id = $1", [
        fourth.id,
        at,
      ]);
      const due = async () =>
        await server.chat.runRoutine({ id: ana.id }, fourth.id, at, at);
      await expect(due()).rejects.toThrow(REFUSALS.busy);
      const { rows } = await pool.query<{ enabled: boolean; next_at: string }>(
        "SELECT enabled, next_at FROM routines WHERE id = $1",
        [fourth.id]
      );
      expect(rows).toStrictEqual([{ enabled: true, next_at: String(at) }]);
      release();
      await server.replies.idle();
      await answered(await due());
    }, 60_000);

    it("takes a new attempt at a routine's answer as asked by its person", async () => {
      const ana = await someone();
      const failed = await ana.run("This one fails");
      await server.replies.idle();
      await pool.query("UPDATE messages SET text = 'Mended' WHERE id = $1", [
        failed?.id,
      ]);
      const runs = [await ana.run(), await ana.run(), await ana.run()];
      const { rows } = await pool.query<{ id: string }>(
        "SELECT id FROM agent_replies WHERE request_id = $1",
        [failed?.id]
      );
      await server.replies.retry(ana.id, rows[0]?.id ?? "");
      await answered(failed);
      await expect(states(...runs)).resolves.toStrictEqual([
        "running",
        "running",
        "pending",
      ]);
    }, 60_000);

    it("ends the ones that ran when the server stopped, and runs the one that waited", async () => {
      const ana = await someone();
      const runs = [await ana.run(), await ana.run(), await ana.run()];
      await held(ROUTINES);
      await server.replies.stop();
      waiting = [];
      await start();
      await held(1);
      await expect(states(...runs)).resolves.toStrictEqual([
        "failed",
        "failed",
        "running",
      ]);
      const { rows } = await pool.query<{ text: string }>(
        `SELECT m.text FROM agent_replies r JOIN messages m ON m.id = r.answer_id
          WHERE r.request_id = ANY ($1) AND r.reason = 'interrupted'`,
        [runs.map((m) => m?.id)]
      );
      const text = routineFailureNote("interrupted");
      expect(rows).toStrictEqual([{ text }, { text }]);
      release();
      await answered(runs[2]);
    }, 60_000);
  }
);
