// A routine that is saved, or turned off, once a run of it began (docs/postgres-routines.md, "Changed while it runs"), on
// a real queue and PostgreSQL: that run ends there, posts nothing and is not taken up again, and the next one asks what
// the routine says now. The provider is the test's own: it does what each step says, and keeps what it was sent.
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Pool, PoolClient } from "pg";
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
import { PostgresPeople } from "../src/core/postgres/people";
import { Refusal } from "../src/core/postgres/refusal";
import type { PostgresRoutines } from "../src/core/postgres/routines";
import { PostgresWiki } from "../src/core/postgres/wiki";
import { serveRoutines } from "../src/server/postgres-routines";
import type { Message, Routine, RoutineInput } from "../src/shared/types";
import { latch } from "./helpers/latch";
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

type Step = (
  request: ReplyRequest,
  signal: AbortSignal
) => Promise<ReplyOutcome> | ReplyOutcome;

const { owner } = FIXTURE;
const PAGE = "Open calls";
const OLD = "Sum up the open calls";
const NEW = "Sum up the closed calls";
const ANSWER = "Seven calls wait";
const GONE = { reason: "revoked", status: "refused", text: null };

const answer: Step = () => ({ cut: false, ok: true, text: ANSWER, tokens: 1 });
const cut: Step = () => ({ cut: true, ok: true, text: ANSWER, tokens: 1 });
const failing: Step = () => ({ ok: false, reason: "unavailable" });
const lookup: Step = () => ({
  calls: [{ arguments: JSON.stringify({ page: PAGE }), name: "wiki_read" }],
  continuation: { callIds: ["call_1"], items: [] },
  cut: false,
  ok: true,
  text: "",
  tokens: 10,
});
type Change = (signal: AbortSignal) => Promise<unknown>;
const nothing: Change = async () => {
  await Promise.resolve();
};
// What the provider does, with this done while it does it.
const during =
  (change: Change, step: Step): Step =>
  async (request, signal) => {
    const outcome = await step(request, signal);
    await change(signal);
    return outcome;
  };
const asked = (request?: ReplyRequest): string | undefined =>
  request?.input.at(-1)?.text;

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "a routine saved while it runs, on PostgreSQL",
  () => {
    let root = "";
    let alpha: ProofInstallation;
    let pool: Pool;
    let admin: PostgresAdministration;
    let server: ReturnType<typeof agentChat> | undefined;
    let made = 0;

    beforeAll(async () => {
      root = mkdtempSync(path.join(tmpdir(), "pg-routine-saved-"));
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("An installation is needed");
      }
      alpha = first;
      pool = await startInstallation(alpha);
      admin = new PostgresAdministration(pool);
      await new PostgresWiki(pool).save(owner, {
        body: "seven calls wait",
        kind: "Project",
        title: PAGE,
      });
    }, 300_000);

    let holder: PoolClient;
    beforeEach(async () => {
      holder = await pool.connect();
    });

    afterEach(async () => {
      await holder.query("ROLLBACK");
      holder.release();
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

    // A channel with an agent that reads the wiki and a routine of an administrator's, saved the way the server does it.
    const setup = async (...steps: Step[]) => {
      const sent: ReplyRequest[] = [];
      const heard: ChatDelivery[] = [];
      const service: AgentService = {
        model: "test",
        reply: async (request, signal) => {
          sent.push(request);
          const step = steps.shift();
          if (step === undefined) {
            throw new Error("One call more than expected");
          }
          return await step(request, signal);
        },
      };
      server = agentChat(pool, {
        deliver: (out) => {
          heard.push(...out);
        },
        revocations: revocationsOf(alpha),
        service,
      });
      const { agents, chat, replies } = server;
      const routines: PostgresRoutines = serveRoutines(
        {
          chat,
          register: () => {
            // Its methods are not called by name here.
          },
          replies,
          tell: () => {
            // Nor who hears that the list changed.
          },
        },
        pool
      );
      await replies.start();
      const handle = `keeper-${(made += 1)}`;
      const agent = await agents.create(owner, {
        handle,
        name: handle,
        wiki: "read",
      });
      const writer = await join("admin");
      const reader = await join("member");
      const channelOf = async (): Promise<string> =>
        await new PostgresChannels(pool, chat).createChannel(
          { id: owner },
          {
            agentIds: [agent.id],
            name: `calls-${(made += 1)}`,
            people: [writer, reader],
          }
        );
      const channel = await channelOf();
      const input: RoutineInput = {
        agentId: agent.id,
        conversationId: channel,
        enabled: true,
        name: "Calls",
        prompt: OLD,
        schedule: { days: [1], time: "09:00" },
        scope: "channel",
      };
      const routine: Routine = await routines.save(writer, input);
      const { id } = routine;
      const save = async (
        change: Partial<RoutineInput> = {},
        person = writer
      ): Promise<Routine> =>
        await routines.save(person, { ...input, id, ...change });
      const start = async (person: string = owner): Promise<Message> => {
        const message = await chat.runRoutine({ id: person }, id);
        if (message === undefined) {
          throw new Error("The run didn't start");
        }
        return message;
      };
      // What the clock does with a routine that is due.
      const due = async (): Promise<Message | undefined> => {
        const at = Date.now();
        await pool.query("UPDATE routines SET next_at = $2 WHERE id = $1", [
          id,
          at,
        ]);
        return await chat.runRoutine({ id: writer }, id, at, at);
      };
      // The last reply to this request as it is now, and what the agent said there.
      const reply = async (message: Message | undefined) => {
        const { rows } = await pool.query<{
          id: string;
          reason: string | null;
          status: string;
          text: string | null;
        }>(
          `SELECT r.id, r.reason, r.status, m.text FROM agent_replies r LEFT JOIN messages m ON m.id = r.answer_id
            WHERE r.request_id = $1 ORDER BY r.parent_reply_id IS NULL, r.created_at DESC LIMIT 1`,
          [message?.id]
        );
        return rows[0];
      };
      const settled = async (message: Message | undefined) => {
        await replies.idle();
        await chat.idle();
        return await reply(message);
      };
      // Whether the page offers another attempt at the last of their answers.
      const offered = async (): Promise<boolean> => {
        const [last] = await replies.replies(owner, channel);
        return last !== undefined && last.attemptUnavailable !== true;
      };
      return {
        agent,
        channel,
        channelOf,
        chat,
        due,
        heard,
        id,
        input,
        offered,
        reader,
        replies,
        reply,
        routines,
        save,
        sent,
        settled,
        start,
        writer,
      };
    };
    type Setup = Awaited<ReturnType<typeof setup>>;

    // How many sessions wait for another one's lock.
    const waiting = async (): Promise<number> => {
      const { rows } = await pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0 AND datname = current_database()"
      );
      return rows.length;
    };

    const changes: {
      how: string;
      next: string;
      save: (d: Setup) => Promise<unknown>;
    }[] = [
      {
        how: "turned off",
        next: OLD,
        save: async (d) => await d.save({ enabled: false }),
      },
      {
        how: "saved with another request",
        next: NEW,
        save: async (d) => await d.save({ prompt: NEW }),
      },
      {
        how: "saved as it was by someone else",
        next: OLD,
        save: async (d) => await d.save({}, owner),
      },
    ];

    it.each(
      changes.flatMap((change) => [
        { ...change, step: lookup, when: "looks something up" },
        { ...change, step: answer, when: "writes its answer" },
      ])
    )(
      "ends a run at once when the routine is $how while it $when, and the next one goes by what it says now",
      async ({ next, save, step }) => {
        let change = nothing;
        const d = await setup(
          during(async (signal) => {
            await change(signal);
          }, step),
          answer
        );
        const ended: unknown[] = [];
        change = async (signal) => {
          await save(d);
          // Before the provider comes back: the call was dropped too.
          const { rows } = await pool.query<{ reason: string; status: string }>(
            "SELECT status, reason FROM agent_replies WHERE conversation_id = $1",
            [d.channel]
          );
          ended.push(...rows, signal.aborted);
        };
        await expect(d.settled(await d.start())).resolves.toMatchObject(GONE);
        expect(ended).toStrictEqual([
          { reason: "revoked", status: "refused" },
          true,
        ]);
        expect(d.sent).toHaveLength(1);
        expect(asked(d.sent[0])).toBe(OLD);

        await expect(d.settled(await d.start())).resolves.toMatchObject({
          status: "done",
          text: ANSWER,
        });
        expect(asked(d.sent[1])).toBe(next);
      },
      60_000
    );

    it("never sends a run that was still waiting when the routine was saved", async () => {
      const d = await setup(answer);
      await d.replies.stop();
      const first = await d.start();
      await expect(d.reply(first)).resolves.toMatchObject({
        status: "pending",
      });
      await d.save({ prompt: NEW });
      await expect(d.reply(first)).resolves.toMatchObject(GONE);
      const second = await d.start();
      await d.replies.start();
      await expect(d.settled(second)).resolves.toMatchObject({
        status: "done",
      });
      await expect(d.reply(first)).resolves.toMatchObject(GONE);
      expect(d.sent.map(asked)).toStrictEqual([NEW]);
    }, 60_000);

    it.each([
      { attempt: "retry" as const, ended: "failed", step: failing },
      { attempt: "continue" as const, ended: "was cut", step: cut },
    ])(
      "takes no new attempt ($attempt) at a run that $ended before the routine was saved",
      async ({ attempt, step }) => {
        const d = await setup(step, step);
        const first = await d.settled(await d.start());
        await expect(d.offered()).resolves.toBeTruthy();
        await d.save({}, owner);
        await expect(d.offered()).resolves.toBeFalsy();
        await expect(
          d.replies[attempt](owner, first?.id ?? "")
        ).rejects.toMatchObject({ code: "not-found" });
        expect(d.sent).toHaveLength(1);

        // One of the routine as it is now is still offered.
        await d.settled(await d.start());
        await expect(d.offered()).resolves.toBeTruthy();
      },
      60_000
    );

    it("ends a new attempt under way too, and one stopped by its person stays stopped", async () => {
      let change = nothing;
      const d = await setup(
        failing,
        during(async (signal) => {
          await change(signal);
        }, answer)
      );
      const start = await d.start();
      const failed = await d.settled(start);
      change = async () => await d.save();
      await d.replies.retry(owner, failed?.id ?? "");
      const again = await d.settled(start);
      expect(again).toMatchObject(GONE);
      expect(again?.id).not.toBe(failed?.id);
      expect(d.sent).toHaveLength(2);

      await d.replies.stop();
      const stopped = await d.start();
      const { id = "" } = (await d.reply(stopped)) ?? {};
      await d.replies.cancel(owner, id);
      await d.save();
      await expect(d.reply(stopped)).resolves.toMatchObject({
        reason: null,
        status: "cancelled",
      });
      await expect(d.replies.retry(owner, id)).rejects.toMatchObject({
        code: "not-found",
      });
    }, 60_000);

    const harmless: { save: (d: Setup) => Promise<unknown>; what: string }[] = [
      {
        save: async (d) => {
          await d.routines.watch(d.reader, d.id, true);
          await d.routines.watch(d.reader, d.id, false);
          await d.routines.watch(d.reader, d.id, true);
        },
        what: "someone watches it or stops watching",
      },
      {
        // Another person's run of it, which waits for its own turn.
        save: async (d) => await d.start(d.writer),
        what: "it runs again",
      },
      {
        save: async (d) => {
          const other = await d.routines.save(d.writer, {
            ...d.input,
            name: "Another",
          });
          await d.routines.save(d.writer, { ...d.input, id: other.id });
        },
        what: "another routine of the same agent there is saved",
      },
      {
        // Only an administrator changes a channel's.
        save: async (d) => {
          await expect(
            d.save({ enabled: false }, d.reader)
          ).rejects.toBeInstanceOf(Refusal);
        },
        what: "someone who may not change it tries to",
      },
    ];

    it.each(harmless)(
      "goes on when $what",
      async ({ save }) => {
        let change = nothing;
        const d = await setup(
          during(async (signal) => {
            await change(signal);
          }, answer),
          answer
        );
        change = async () => await save(d);
        await expect(d.settled(await d.start())).resolves.toMatchObject({
          reason: null,
          status: "done",
          text: ANSWER,
        });
      },
      60_000
    );

    it("goes on when the clock turns off the one it ran for the only time, and can be tried again", async () => {
      const d = await setup(failing, answer);
      await d.save({ schedule: { days: [1], once: true, time: "09:00" } });
      const start = await d.due();
      const failed = await d.settled(start);
      expect(failed?.status).toBe("failed");
      const { rows } = await pool.query(
        "SELECT enabled FROM routines WHERE id = $1",
        [d.id]
      );
      expect(rows).toStrictEqual([{ enabled: false }]);
      await d.replies.retry(d.writer, failed?.id ?? "");
      await expect(d.settled(start)).resolves.toMatchObject({
        status: "done",
        text: ANSWER,
      });
    }, 60_000);

    it("leaves alone an answer to a person by the same agent there", async () => {
      let change = nothing;
      const d = await setup(
        during(async (signal) => {
          await change(signal);
        }, answer)
      );
      change = async () => await d.save({ enabled: false });
      const message = await d.chat.sendMessage(
        { id: owner },
        { conversationId: d.channel, text: `@${d.agent.handle} how many?` }
      );
      await expect(d.settled(message)).resolves.toMatchObject({
        status: "done",
        text: ANSWER,
      });
    }, 60_000);

    it("ends every run under way each time it is saved, however soon after the last one", async () => {
      const { open, opened } = latch();
      const wait: Step = during(async () => {
        await opened;
      }, answer);
      const d = await setup(wait, wait, answer);
      const first = await d.start();
      await d.save({ prompt: NEW });
      const second = await d.start(d.writer);
      await Promise.all([d.save({ prompt: NEW }), d.save({}, owner)]);
      const over = [await d.reply(first), await d.reply(second)];
      expect(over).toMatchObject([GONE, GONE]);
      open();
      await expect(d.settled(first)).resolves.toMatchObject(GONE);
      await expect(d.settled(second)).resolves.toMatchObject(GONE);
      const { rows } = await pool.query(
        "SELECT revision FROM routines WHERE id = $1",
        [d.id]
      );
      expect(rows).toStrictEqual([{ revision: 3 }]);
      await expect(d.settled(await d.start())).resolves.toMatchObject({
        status: "done",
      });
    }, 60_000);

    it("ends where it ran when the routine goes to another channel meanwhile", async () => {
      let change = nothing;
      const ended: unknown[] = [];
      const d = await setup(
        during(async (signal) => {
          await change(signal);
        }, answer)
      );
      const other = await d.channelOf();
      const start = await d.start();
      change = async () => {
        await d.save({ conversationId: other }, owner);
        ended.push(await d.reply(start));
      };
      await expect(d.settled(start)).resolves.toMatchObject(GONE);
      expect(ended).toMatchObject([GONE]);
    }, 60_000);

    it("posts the whole answer when the save comes while it is being posted", async () => {
      const d = await setup(
        during(async () => {
          // The answer waits to be written, holding the conversation.
          await holder.query("BEGIN");
          await holder.query("LOCK TABLE messages IN SHARE MODE");
        }, answer)
      );
      const start = await d.start();
      await expect.poll(waiting, { timeout: 5000 }).toBe(1);
      const saved = d.save({ enabled: false });
      await expect.poll(waiting, { timeout: 5000 }).toBe(2);
      await holder.query("COMMIT");
      await expect(saved).resolves.toMatchObject({ enabled: false });
      await expect(d.settled(start)).resolves.toMatchObject({
        reason: null,
        status: "done",
        text: ANSWER,
      });
    }, 60_000);

    it("posts nothing when the answer comes while the routine is being saved", async () => {
      let saved: Promise<Routine> | undefined;
      let change = nothing;
      const d = await setup(
        during(async (signal) => {
          await change(signal);
        }, answer)
      );
      change = async () => {
        // The save waits to be recorded, holding the conversation and the routine.
        await holder.query("BEGIN");
        await holder.query("LOCK TABLE activity IN SHARE MODE");
        saved = d.save({ enabled: false });
        await expect.poll(waiting, { timeout: 5000 }).toBe(1);
      };
      const start = await d.start();
      await expect.poll(waiting, { timeout: 5000 }).toBe(2);
      await holder.query("COMMIT");
      await expect(saved).resolves.toMatchObject({ enabled: false });
      await expect(d.settled(start)).resolves.toMatchObject(GONE);
      expect(d.heard.map(({ event }) => event)).not.toContainEqual(
        expect.objectContaining({
          message: expect.objectContaining({ text: ANSWER }) as unknown,
        })
      );
    }, 60_000);

    it("goes by the first version for a run from before they kept one", async () => {
      let change = nothing;
      const d = await setup(
        during(async (signal) => {
          await change(signal);
        }, failing),
        answer,
        failing,
        during(async (signal) => {
          await change(signal);
        }, answer)
      );
      // As the version before wrote them: without the new column.
      const old = async (): Promise<void> => {
        await pool.query(
          "UPDATE messages SET routine_revision = NULL WHERE conversation_id = $1",
          [d.channel]
        );
      };
      change = old;
      const first = await d.start();
      const failed = await d.settled(first);
      expect(failed?.status).toBe("failed");
      // Nobody saved it since: it goes on, and can be tried again.
      await d.replies.retry(owner, failed?.id ?? "");
      await expect(d.settled(first)).resolves.toMatchObject({ status: "done" });

      const second = await d.settled(await d.start());
      change = async () => {
        await old();
        await d.save();
      };
      await expect(d.settled(await d.start())).resolves.toMatchObject(GONE);
      await expect(
        d.replies.retry(owner, second?.id ?? "")
      ).rejects.toMatchObject({ code: "not-found" });
      expect(d.sent).toHaveLength(4);
    }, 60_000);

    it("tells no page which version of the routine a run is of", async () => {
      const d = await setup(answer);
      await d.save();
      const start = await d.start();
      await d.settled(start);
      const { rows } = await pool.query(
        "SELECT routine_revision FROM messages WHERE id = $1",
        [start.id]
      );
      expect(rows).toStrictEqual([{ routine_revision: 1 }]);
      const page = JSON.stringify([
        start,
        d.heard,
        await d.routines.list(owner),
        await d.chat.threadMessages({ id: owner }, { rootId: start.id }),
      ]);
      expect(page).toContain(ANSWER);
      expect(page).not.toMatch(/revision/iu);
    }, 60_000);
  }
);
