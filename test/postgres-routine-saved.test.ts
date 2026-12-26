// A routine that is saved, turned off or deleted once a run of it began (docs/postgres-routines.md, "Changed while it
// runs"), on a real queue and PostgreSQL. When it was turned off or deleted, or says something else, that run ends there,
// posts nothing and is not taken up again, and the next one asks what the routine says now. When it says the same, the run
// goes on. The provider is the test's own: it does what each step says, and keeps what it was sent.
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
const OTHER = "Sum up every call";
const ONCE = { days: [1], once: true, time: "09:00" };
const ANSWER = "Seven calls wait";
// Not `revoked`, which is of whoever lost access: the routine is what changed.
const GONE = { reason: "interrupted", status: "refused", text: null };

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
  "a routine saved or deleted while it runs, on PostgreSQL",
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
      const calls: Promise<ReplyOutcome>[] = [];
      const heard: ChatDelivery[] = [];
      const told: { conversationId: string; personId: string }[] = [];
      const service: AgentService = {
        model: "test",
        reply: async (request, signal) => {
          sent.push(request);
          const step = steps.shift();
          if (step === undefined) {
            throw new Error("One call more than expected");
          }
          const call = Promise.resolve(step(request, signal));
          calls.push(call);
          return await call;
        },
      };
      server = agentChat(pool, {
        changed: (personId, conversationId) => {
          told.push({ conversationId, personId });
        },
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
      const spare = await agents.create(owner, {
        handle: `${handle}-spare`,
        name: `${handle}-spare`,
      });
      const writer = await join("admin");
      const reader = await join("member");
      const channelOf = async (): Promise<string> =>
        await new PostgresChannels(pool, chat).createChannel(
          { id: owner },
          {
            agentIds: [agent.id, spare.id],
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
      const remove = async (person = writer): Promise<boolean> =>
        await routines.remove(person, id);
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
        // A call that was dropped: the reply is over before the provider comes back.
        await Promise.allSettled(calls);
        await chat.idle();
        return await reply(message);
      };
      const revision = async (): Promise<number | undefined> => {
        const { rows } = await pool.query<{ revision: number }>(
          "SELECT revision FROM routines WHERE id = $1",
          [id]
        );
        return rows[0]?.revision;
      };
      // Whom the server tells to read their answers again while this goes on, by the time it is done.
      const toldBy = async (change: () => Promise<unknown>) => {
        const before = told.length;
        await change();
        return told.slice(before);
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
        remove,
        replies,
        reply,
        revision,
        routines,
        save,
        sent,
        settled,
        spare,
        start,
        toldBy,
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
          const told = await d.toldBy(async () => await save(d));
          // Before the provider comes back: the call was dropped too.
          const { rows } = await pool.query<{ reason: string; status: string }>(
            "SELECT status, reason FROM agent_replies WHERE conversation_id = $1",
            [d.channel]
          );
          // What the page of whoever asked reads once told, whoever saved it.
          const read = await d.replies.replies(owner, d.channel);
          ended.push(...rows, signal.aborted, told, ...read);
        };
        await expect(d.settled(await d.start())).resolves.toMatchObject(GONE);
        expect(ended).toMatchObject([
          { reason: "interrupted", status: "refused" },
          true,
          [{ conversationId: d.channel, personId: owner }],
          { reason: "interrupted", status: "refused" },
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

    it("never sends a run that was still waiting when the request changed", async () => {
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
      { step: lookup, when: "looks something up" },
      { step: answer, when: "writes its answer" },
    ])(
      "ends a run at once when the routine is deleted while it $when",
      async ({ step }) => {
        let change = nothing;
        const d = await setup(
          during(async (signal) => {
            await change(signal);
          }, step)
        );
        const start = await d.start();
        const ended: unknown[] = [];
        change = async (signal) => {
          const told = await d.toldBy(async () => await d.remove());
          // Before the provider comes back: the call was dropped too.
          ended.push(await d.reply(start), signal.aborted, told);
        };
        await expect(d.settled(start)).resolves.toMatchObject(GONE);
        expect(ended).toMatchObject([
          GONE,
          true,
          [{ conversationId: d.channel, personId: owner }],
        ]);
        expect(d.sent).toHaveLength(1);
        await expect(d.start()).rejects.toBeInstanceOf(Refusal);
      },
      60_000
    );

    it("ends the run of a person's own routine when they delete it", async () => {
      let change = nothing;
      const d = await setup(
        during(async (signal) => {
          await change(signal);
        }, answer)
      );
      const mine = await d.routines.save(d.writer, {
        ...d.input,
        name: "Mine",
        scope: "me",
      });
      const start = await d.chat.runRoutine({ id: d.writer }, mine.id);
      const ended: unknown[] = [];
      change = async (signal) => {
        const told = await d.toldBy(async () => {
          await expect(
            d.routines.remove(owner, mine.id)
          ).rejects.toBeInstanceOf(Refusal);
          ended.push(await d.reply(start));
          await d.routines.remove(d.writer, mine.id);
        });
        ended.push(await d.reply(start), signal.aborted, told);
      };
      await expect(d.settled(start)).resolves.toMatchObject(GONE);
      expect(ended).toMatchObject([
        { status: "running" },
        GONE,
        true,
        [{ conversationId: d.channel, personId: d.writer }],
      ]);
    }, 60_000);

    it("never sends a run that was still waiting when the routine was deleted", async () => {
      const d = await setup();
      await d.replies.stop();
      const start = await d.start();
      await d.remove();
      await expect(d.reply(start)).resolves.toMatchObject(GONE);
      await d.replies.start();
      await expect(d.settled(start)).resolves.toMatchObject(GONE);
      expect(d.sent).toStrictEqual([]);
    }, 60_000);

    it("gives the places of a deleted routine's runs to the ones that wait", async () => {
      // As a provider does: it comes back when the call is dropped.
      const wait: Step = during(async (signal) => {
        await new Promise((resolve) => {
          signal.addEventListener("abort", resolve);
        });
      }, answer);
      const d = await setup(wait, wait, answer);
      const other = await d.routines.save(d.writer, {
        ...d.input,
        name: "Another",
        prompt: OTHER,
      });
      const runs = [await d.start(), await d.start(d.writer)];
      await expect.poll(() => d.sent.length, { timeout: 5000 }).toBe(2);
      const next = await d.chat.runRoutine({ id: owner }, other.id);
      await expect(d.reply(next)).resolves.toMatchObject({ status: "pending" });
      await d.remove();
      await expect
        .poll(async () => await d.reply(next), { timeout: 5000 })
        .toMatchObject({ status: "done", text: ANSWER });
      expect(d.sent.map(asked)).toStrictEqual([OLD, OLD, OTHER]);
      for (const run of runs) {
        // oxlint-disable-next-line no-await-in-loop -- one after the other
        await expect(d.reply(run)).resolves.toMatchObject(GONE);
      }
    }, 60_000);

    const attempts = [
      { attempt: "retry" as const, ended: "failed", step: failing },
      { attempt: "continue" as const, ended: "was cut", step: cut },
    ];

    it.each(attempts)(
      "takes no new attempt ($attempt) at a run that $ended before the routine was deleted",
      async ({ attempt, step }) => {
        const d = await setup(step);
        const first = await d.settled(await d.start());
        await expect(d.offered()).resolves.toBeTruthy();
        await d.remove();
        await expect(d.offered()).resolves.toBeFalsy();
        await expect(
          d.replies[attempt](owner, first?.id ?? "")
        ).rejects.toMatchObject({ code: "not-found" });
        expect(d.sent).toHaveLength(1);
      },
      60_000
    );

    it.each(attempts)(
      "takes no new attempt ($attempt) at a run that $ended before someone else saved the routine",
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

    it("ends a new attempt under way at once too, and one stopped by its person stays stopped", async () => {
      let change = nothing;
      const ended: unknown[] = [];
      const d = await setup(
        failing,
        during(async (signal) => {
          await change(signal);
        }, answer)
      );
      const start = await d.start();
      const failed = await d.settled(start);
      change = async (signal) => {
        const told = await d.toldBy(async () => await d.save({ prompt: NEW }));
        // Before the provider comes back.
        ended.push(await d.reply(start), signal.aborted, told);
      };
      await d.replies.retry(owner, failed?.id ?? "");
      const again = await d.settled(start);
      expect(again).toMatchObject(GONE);
      expect(again?.id).not.toBe(failed?.id);
      expect(ended).toStrictEqual([
        again,
        true,
        [{ conversationId: d.channel, personId: owner }],
      ]);
      expect(d.sent).toHaveLength(2);

      await d.replies.stop();
      const stopped = await d.start();
      const { id = "" } = (await d.reply(stopped)) ?? {};
      await d.replies.cancel(owner, id);
      await d.save({ prompt: OLD });
      await expect(d.reply(stopped)).resolves.toMatchObject({
        reason: null,
        status: "cancelled",
      });
      await expect(d.replies.retry(owner, id)).rejects.toMatchObject({
        code: "not-found",
      });
    }, 60_000);

    it("ends a new attempt under way at once when the routine is deleted", async () => {
      let change = nothing;
      const ended: unknown[] = [];
      const d = await setup(
        failing,
        during(async (signal) => {
          await change(signal);
        }, answer)
      );
      const start = await d.start();
      const failed = await d.settled(start);
      await expect(d.offered()).resolves.toBeTruthy();
      change = async (signal) => {
        await d.remove();
        // Before the provider comes back.
        ended.push(await d.reply(start), signal.aborted);
      };
      await d.replies.retry(owner, failed?.id ?? "");
      await expect(d.settled(start)).resolves.toMatchObject(GONE);
      expect(ended).toMatchObject([GONE, true]);
    }, 60_000);

    const harmless: { save: (d: Setup) => Promise<unknown>; what: string }[] = [
      {
        save: async (d) => await d.save(),
        what: "it is saved as it was",
      },
      {
        save: async (d) => await d.save({ name: "Calls of the week" }),
        what: "only its name changes",
      },
      {
        save: async (d) =>
          await d.save({ schedule: { days: [2, 4], time: "10:30" } }),
        what: "only its time changes",
      },
      {
        // The server keeps it without them.
        save: async (d) => await d.save({ prompt: `  ${OLD}\n ` }),
        what: "its request comes with spaces around it",
      },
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
          await d.routines.save(d.writer, {
            ...d.input,
            id: other.id,
            prompt: NEW,
          });
        },
        what: "another routine of the same agent there changes",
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
      {
        save: async (d) => {
          await expect(d.remove(d.reader)).rejects.toBeInstanceOf(Refusal);
        },
        what: "someone who may not delete it tries to",
      },
      {
        save: async (d) => {
          const other = await d.routines.save(d.writer, {
            ...d.input,
            name: "Another",
          });
          await d.routines.remove(d.writer, other.id);
        },
        what: "another routine of the same agent there is deleted",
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
        await expect(d.revision()).resolves.toBe(0);
      },
      60_000
    );

    it("can still be tried again when the routine was saved since, but says the same", async () => {
      const d = await setup(failing, answer);
      const start = await d.start();
      const failed = await d.settled(start);
      await d.save({ name: "Calls of the week" });
      await expect(d.offered()).resolves.toBeTruthy();
      await d.replies.retry(owner, failed?.id ?? "");
      await expect(d.settled(start)).resolves.toMatchObject({
        status: "done",
        text: ANSWER,
      });
    }, 60_000);

    // Of one that is off, or that the clock turned off as this run began: nobody turns it off by saving it so.
    const whileOff: {
      ends: boolean;
      save: (d: Setup) => Promise<unknown>;
      what: string;
    }[] = [
      {
        ends: false,
        save: async (d) => await d.save({ enabled: false, name: "Calls once" }),
        what: "is saved and stays off",
      },
      {
        ends: false,
        save: async (d) => await d.save({ enabled: true }),
        what: "is turned on",
      },
      {
        ends: true,
        save: async (d) => {
          await d.save({ enabled: true });
          await d.save({ enabled: false });
        },
        what: "is turned on and then off",
      },
      {
        ends: true,
        save: async (d) => await d.save({ enabled: false, prompt: NEW }),
        what: "stays off with another request",
      },
    ];
    const starts: {
      off: Partial<RoutineInput>;
      run: (d: Setup) => Promise<Message | undefined>;
      which: string;
    }[] = [
      {
        off: { schedule: ONCE },
        run: async (d) => await d.due(),
        which: "that runs only once",
      },
      {
        off: { enabled: false },
        run: async (d) => await d.start(d.writer),
        which: "that was off",
      },
    ];

    it.each(
      starts.flatMap((start) =>
        whileOff.map((change) => ({
          ...start,
          ...change,
          outcome: change.ends ? "ends" : "goes on",
        }))
      )
    )(
      "$outcome when a routine $which $what",
      async ({ ends, off, run, save }) => {
        let change = nothing;
        const d = await setup(
          during(async (signal) => {
            await change(signal);
          }, answer)
        );
        await d.save(off);
        const before = await d.revision();
        change = async () => await save(d);
        await expect(d.settled(await run(d))).resolves.toMatchObject(
          ends ? GONE : { reason: null, status: "done", text: ANSWER }
        );
        await expect(d.revision()).resolves.toBe((before ?? 0) + Number(ends));
      },
      60_000
    );

    it("goes on when the clock turns off the one it ran for the only time, and can be tried again", async () => {
      const d = await setup(failing, answer);
      await d.save({ schedule: ONCE });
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

    it("ends every run under way each time it changes, however soon after the last one", async () => {
      const { open, opened } = latch();
      const wait: Step = during(async () => {
        await opened;
      }, answer);
      const d = await setup(wait, wait, answer);
      const first = await d.start();
      // Two at once that say the same change it once.
      await Promise.all([d.save({ prompt: NEW }), d.save({ prompt: NEW })]);
      await expect(d.reply(first)).resolves.toMatchObject(GONE);
      await expect(d.revision()).resolves.toBe(1);
      const second = await d.start(d.writer);
      await d.save({ prompt: NEW });
      await expect(d.reply(second)).resolves.toMatchObject({ reason: null });
      await Promise.all([d.save({ prompt: OTHER }), d.save({}, owner)]);
      await expect(d.reply(second)).resolves.toMatchObject(GONE);
      await expect(d.revision()).resolves.toBe(3);
      open();
      await expect(d.settled(first)).resolves.toMatchObject(GONE);
      await expect(d.settled(second)).resolves.toMatchObject(GONE);
      await expect(d.settled(await d.start())).resolves.toMatchObject({
        status: "done",
      });
    }, 60_000);

    it.each([
      {
        to: async (d: Setup) => ({ conversationId: await d.channelOf() }),
        what: "to another channel",
      },
      {
        to: async (d: Setup) => await Promise.resolve({ agentId: d.spare.id }),
        what: "to another agent",
      },
    ])(
      "ends where it ran when the routine goes $what meanwhile",
      async ({ to }) => {
        let change = nothing;
        const ended: unknown[] = [];
        const d = await setup(
          during(async (signal) => {
            await change(signal);
          }, answer)
        );
        const other = await to(d);
        const start = await d.start();
        change = async () => {
          await d.save(other);
          ended.push(await d.reply(start));
        };
        await expect(d.settled(start)).resolves.toMatchObject(GONE);
        expect(ended).toMatchObject([GONE]);
      },
      60_000
    );

    const races: {
      end: (d: Setup) => Promise<unknown>;
      what: string;
    }[] = [
      {
        end: async (d) => await d.save({ enabled: false }),
        what: "turned off",
      },
      { end: async (d) => await d.remove(), what: "deleted" },
    ];

    it.each(races)(
      "posts the whole answer when the routine is $what while it is being posted",
      async ({ end }) => {
        const d = await setup(
          during(async () => {
            // The answer waits to be written, holding the conversation.
            await holder.query("BEGIN");
            await holder.query("LOCK TABLE messages IN SHARE MODE");
          }, answer)
        );
        const start = await d.start();
        await expect.poll(waiting, { timeout: 5000 }).toBe(1);
        const over = end(d);
        await expect.poll(waiting, { timeout: 5000 }).toBe(2);
        await holder.query("COMMIT");
        await over;
        await expect(d.settled(start)).resolves.toMatchObject({
          reason: null,
          status: "done",
          text: ANSWER,
        });
      },
      60_000
    );

    it.each(races)(
      "posts nothing when the answer comes while the routine is being $what",
      async ({ end }) => {
        let over: Promise<unknown> | undefined;
        let change = nothing;
        const d = await setup(
          during(async (signal) => {
            await change(signal);
          }, answer)
        );
        change = async () => {
          // The change waits to be recorded, holding the conversation and the routine.
          await holder.query("BEGIN");
          await holder.query("LOCK TABLE activity IN SHARE MODE");
          over = end(d);
          await expect.poll(waiting, { timeout: 5000 }).toBe(1);
        };
        const start = await d.start();
        await expect.poll(waiting, { timeout: 5000 }).toBe(2);
        await holder.query("COMMIT");
        await over;
        await expect(d.settled(start)).resolves.toMatchObject(GONE);
        expect(d.heard.map(({ event }) => event)).not.toContainEqual(
          expect.objectContaining({
            message: expect.objectContaining({ text: ANSWER }) as unknown,
          })
        );
      },
      60_000
    );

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
      // It says the same since: it goes on, and can be tried again.
      await d.save();
      await d.replies.retry(owner, failed?.id ?? "");
      await expect(d.settled(first)).resolves.toMatchObject({ status: "done" });

      const second = await d.settled(await d.start());
      change = async () => {
        await old();
        await d.save({ prompt: NEW });
      };
      await expect(d.settled(await d.start())).resolves.toMatchObject(GONE);
      await expect(
        d.replies.retry(owner, second?.id ?? "")
      ).rejects.toMatchObject({ code: "not-found" });
      expect(d.sent).toHaveLength(4);
    }, 60_000);

    it("tells no page which version of the routine a run is of", async () => {
      const d = await setup(answer);
      await d.save({ prompt: NEW });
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
