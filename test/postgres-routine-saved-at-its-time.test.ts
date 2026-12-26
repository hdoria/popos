// A routine that is saved as its time comes, or from a page opened before it ran (docs/postgres-routines.md, "Saved as its
// time comes"), on PostgreSQL. No time runs twice or is lost, and one that runs only once isn't turned on again by a page
// that still showed it on. The two that meet are held in place by a lock, never by a wait. No answer is written here.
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

import { agentChat } from "../src/core/postgres/agent-chat";
import { Refusal } from "../src/core/postgres/refusal";
import { PostgresRoutines } from "../src/core/postgres/routines";
import type {
  Message,
  Routine,
  RoutineInput,
  Schedule,
} from "../src/shared/types";
import {
  cleanProof,
  defaultRevocations,
  discardRevocations,
  loadProof,
  prepareProof,
  revocationsOf,
  startInstallation,
} from "./helpers/postgres-proof";

// Of January 2030, whose 7th is a Monday, on the server's clock.
const at = (day: number, hour: number, minute = 0): number =>
  new Date(2030, 0, day, hour, minute).getTime();
const TIME = at(7, 9);
const JUST_BEFORE = TIME - 5;
const JUST_AFTER = TIME + 5;
// The clock looks for what is due every 15 seconds.
const BEFORE_THE_CLOCK = TIME + 10_000;
const LATER = at(7, 10);

const PROMPT = "Sum up the open calls";
const RENAMED = "Calls of the week";
const WEEKLY: Schedule = { days: [1], time: "09:00" };
const TWICE: Schedule = { ...WEEKLY, times: ["09:00", "14:00"] };
const MONTHLY: Schedule = { days: [], monthDay: 7, time: "09:00" };
const ONCE: Schedule = { ...WEEKLY, once: true };
const DATE: Schedule = { date: "2030-01-07", days: [], time: "09:00" };

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "a routine saved as its time comes, on PostgreSQL",
  () => {
    let root = "";
    let pool: Pool;
    let holder: PoolClient;
    let site: ReturnType<typeof agentChat>;
    let store: PostgresRoutines;
    let made = 0;

    beforeAll(async () => {
      root = mkdtempSync(path.join(tmpdir(), "pg-routine-time-"));
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("An installation is needed");
      }
      pool = await startInstallation(first);
      store = new PostgresRoutines(pool);
      site = agentChat(pool, {
        revocations: revocationsOf(first),
        service: {
          model: "test",
          reply: () => {
            throw new Error("No answer is written here");
          },
        },
      });
      // A run stays waiting where the clock left it.
      await site.replies.stop();
    }, 300_000);

    beforeEach(async () => {
      holder = await pool.connect();
    });

    afterEach(async () => {
      await holder.query("ROLLBACK");
      holder.release();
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

    // A person's own routine in their conversation with the agent, saved an hour before its time.
    const setup = async (schedule: Schedule) => {
      const person = `person-${(made += 1)}`;
      const agent = `scribe-${made}`;
      const dm = `dm-${made}`;
      await pool.query(
        "INSERT INTO people (id, name, role, created_at) VALUES ($1, $1, 'member', 1)",
        [person]
      );
      await pool.query(
        "INSERT INTO agents (id, name, handle, created_at, updated_at) VALUES ($1, $1, $1, 1, 1)",
        [agent]
      );
      await pool.query(
        "INSERT INTO conversations (id, kind, name, owner, created_at) VALUES ($1, 'dm', $2, $3, 1)",
        [dm, agent, person]
      );
      const input: RoutineInput = {
        agentId: agent,
        conversationId: dm,
        enabled: true,
        name: "Calls",
        prompt: PROMPT,
        schedule,
      };
      const opened = await store.save(person, input, at(7, 8));
      const { id } = opened;
      // What a page sends that opened the routine then: all it saw, but for what the person changed.
      const save = async (
        change: Partial<RoutineInput>,
        now: number
      ): Promise<Routine> =>
        await store.save(person, { ...input, id, ...change }, now);
      // As the clock does it: takes the time that is due by then, if there is one.
      const clock = async (now: number): Promise<Message | undefined> => {
        const { rows } = await pool.query<{ next_at: string }>(
          "SELECT next_at FROM routines WHERE id = $1 AND enabled AND next_at <= $2",
          [id, now]
        );
        const [due] = rows;
        return due === undefined
          ? undefined
          : await site.chat.runRoutine(
              { id: person },
              id,
              now,
              Number(due.next_at)
            );
      };
      const byHand = async (now: number): Promise<Message | undefined> =>
        await site.chat.runRoutine({ id: person }, id, now);
      // For which times it posted its request, in order.
      const ran = async (): Promise<number[]> => {
        const { rows } = await pool.query<{ at: string }>(
          "SELECT routine_run->>'scheduledAt' AS at FROM messages WHERE author_kind = 'routine' AND author_id = $1 ORDER BY seq",
          [id]
        );
        return rows.map((row) => Number(row.at));
      };
      const row = async () => {
        const { rows } = await pool.query<{
          enabled: boolean;
          name: string;
          revision: number;
        }>("SELECT enabled, name, revision FROM routines WHERE id = $1", [id]);
        return rows[0];
      };
      const reply = async (message: Message | undefined) => {
        const { rows } = await pool.query<{ status: string }>(
          "SELECT status FROM agent_replies WHERE request_id = $1",
          [message?.id]
        );
        return rows[0]?.status;
      };
      return { byHand, clock, id, opened, person, ran, reply, row, save };
    };

    // How many sessions wait for another one's lock.
    const waiting = async (): Promise<number> => {
      const { rows } = await pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0 AND datname = current_database()"
      );
      return rows.length;
    };

    // The run has the routine and is about to post; the save, which already read what time it is, waits for it.
    const whileItRuns = async <T>(
      run: () => Promise<unknown>,
      save: () => Promise<T>
    ): Promise<PromiseSettledResult<T>> => {
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE messages IN SHARE MODE");
      const running = run();
      await expect.poll(waiting, { timeout: 5000 }).toBe(1);
      const saving = Promise.allSettled([save()]);
      await expect.poll(waiting, { timeout: 5000 }).toBe(2);
      await holder.query("COMMIT");
      await running;
      const [saved] = await saving;
      return saved;
    };

    it.each([
      { next: at(14, 9), schedule: WEEKLY, which: "every week" },
      { next: at(7, 14), schedule: TWICE, which: "twice a day" },
      {
        next: new Date(2030, 1, 7, 9).getTime(),
        schedule: MONTHLY,
        which: "every month",
      },
    ])(
      "runs a time once when the clock takes it while a routine $which is being saved",
      async ({ next, schedule }) => {
        const d = await setup(schedule);
        await expect(
          whileItRuns(
            async () => await d.clock(JUST_AFTER),
            async () => await d.save({ name: RENAMED }, JUST_BEFORE)
          )
        ).resolves.toMatchObject({
          value: { enabled: true, name: RENAMED, nextAt: next },
        });
        await expect(d.clock(BEFORE_THE_CLOCK)).resolves.toBeUndefined();
        await expect(d.ran()).resolves.toStrictEqual([TIME]);
      },
      60_000
    );

    it("goes on to the new times when they change as the clock takes one they still have", async () => {
      const d = await setup(WEEKLY);
      await expect(
        whileItRuns(
          async () => await d.clock(JUST_AFTER),
          async () => await d.save({ schedule: TWICE }, JUST_BEFORE)
        )
      ).resolves.toMatchObject({ value: { nextAt: at(7, 14) } });
      await expect(d.ran()).resolves.toStrictEqual([TIME]);
    }, 60_000);

    it.each([
      { schedule: ONCE, which: "once" },
      { schedule: DATE, which: "on a date" },
    ])(
      "leaves off the one that runs only $which when the clock takes it while its name is saved",
      async ({ schedule }) => {
        const d = await setup(schedule);
        await expect(
          whileItRuns(
            async () => await d.clock(JUST_AFTER),
            async () =>
              await d.save({ name: RENAMED, wasEnabled: true }, JUST_BEFORE)
          )
        ).resolves.toMatchObject({ status: "fulfilled" });
        await expect(d.row()).resolves.toStrictEqual({
          enabled: false,
          name: RENAMED,
          revision: 0,
        });
        await expect(d.clock(LATER)).resolves.toBeUndefined();
        await expect(d.ran()).resolves.toStrictEqual([TIME]);
      },
      60_000
    );

    it("refuses a date the clock takes meanwhile to a page that doesn't say what it saw", async () => {
      const d = await setup(DATE);
      await expect(
        whileItRuns(
          async () => await d.clock(JUST_AFTER),
          async () => await d.save({ name: RENAMED }, JUST_BEFORE)
        )
      ).resolves.toMatchObject({ reason: expect.any(Refusal) as unknown });
      await expect(d.row()).resolves.toMatchObject({
        enabled: false,
        name: "Calls",
      });
      await expect(d.ran()).resolves.toStrictEqual([TIME]);
    }, 60_000);

    it("keeps the time that is due when someone runs it by hand while it is being saved", async () => {
      const d = await setup(WEEKLY);
      await expect(
        whileItRuns(
          async () => await d.byHand(JUST_AFTER),
          async () => await d.save({ name: RENAMED }, JUST_BEFORE)
        )
      ).resolves.toMatchObject({ value: { name: RENAMED, nextAt: TIME } });
      await d.clock(BEFORE_THE_CLOCK);
      await expect(d.ran()).resolves.toStrictEqual([JUST_AFTER, TIME]);
    }, 60_000);

    it.each([
      { now: JUST_AFTER, schedule: WEEKLY, which: "every week" },
      { now: JUST_AFTER, schedule: ONCE, which: "only once" },
      { now: JUST_AFTER, schedule: DATE, which: "on a date" },
      { now: TIME, schedule: WEEKLY, which: "every week, to the millisecond" },
      { now: TIME, schedule: DATE, which: "on a date, to the millisecond" },
    ])(
      "keeps the time that came and the clock didn't take yet, of one that runs $which",
      async ({ now, schedule }) => {
        const d = await setup(schedule);
        await expect(
          d.save({ name: RENAMED, wasEnabled: true }, now)
        ).resolves.toMatchObject({ enabled: true, nextAt: TIME });
        await d.clock(BEFORE_THE_CLOCK);
        await expect(d.ran()).resolves.toStrictEqual([TIME]);
      },
      60_000
    );

    it("runs a time once when someone clicked Run now before it and is served after the clock", async () => {
      const d = await setup(WEEKLY);
      await d.clock(JUST_AFTER);
      await d.byHand(JUST_BEFORE);
      await expect(
        d.save({ name: RENAMED }, JUST_BEFORE)
      ).resolves.toMatchObject({ lastAt: JUST_AFTER, nextAt: at(14, 9) });
      await expect(d.clock(BEFORE_THE_CLOCK)).resolves.toBeUndefined();
      await expect(d.ran()).resolves.toStrictEqual([TIME, JUST_BEFORE]);
    }, 60_000);

    it("lets go of a time that came when the routine no longer runs then", async () => {
      const d = await setup(WEEKLY);
      await expect(
        d.save({ schedule: { days: [1], time: "14:00" } }, JUST_AFTER)
      ).resolves.toMatchObject({ nextAt: at(7, 14) });
      await expect(d.clock(BEFORE_THE_CLOCK)).resolves.toBeUndefined();
    }, 60_000);

    // From a page opened before the only time it runs, and saved after.
    const stale: {
      change: Partial<RoutineInput>;
      next?: number;
      schedule?: Schedule;
      what: string;
    }[] = [
      {
        change: { name: RENAMED, wasEnabled: true },
        what: "stays off when only its name changes",
      },
      {
        change: { name: RENAMED, wasEnabled: true },
        schedule: DATE,
        what: "on a date stays off when only its name changes",
      },
      {
        change: { prompt: "Sum up the closed calls", wasEnabled: true },
        what: "stays off when only its request changes",
      },
      {
        // As the simple look pauses it: all it shows, and the other way around.
        change: { enabled: false },
        what: "stays off when someone pauses it",
      },
      {
        change: {
          schedule: { days: [2], once: true, time: "10:00" },
          wasEnabled: true,
        },
        next: at(8, 10),
        what: "runs again when it gets another time",
      },
      {
        change: { enabled: true, wasEnabled: false },
        next: at(14, 9),
        what: "runs again when someone who sees it off turns it on",
      },
      {
        change: { name: RENAMED },
        next: at(14, 9),
        what: "goes by what it is sent when the page doesn't say what it saw",
      },
    ];

    it.each(stale)(
      "one that ran the only time $what",
      async ({ change, next, schedule = ONCE }) => {
        const d = await setup(schedule);
        await d.clock(JUST_AFTER);
        const saved = await d.save(change, LATER);
        expect(saved.enabled).toBe(next !== undefined);
        expect(saved.nextAt).toBe(next);
        expect(saved).toMatchObject(
          change.name === undefined ? {} : { name: change.name }
        );
        await expect(d.clock(at(7, 23))).resolves.toBeUndefined();
        await expect(d.ran()).resolves.toStrictEqual([TIME]);
      },
      60_000
    );

    // From a page that shows it on at 09:00, after someone else gave it another time.
    const HALF_PAST: Schedule = { ...ONCE, time: "08:30" };
    const TUESDAY: Schedule = { ...ONCE, days: [2], time: "10:00" };
    const moved: {
      asks: Schedule;
      next?: number;
      off?: boolean;
      to: Schedule;
      what: string;
    }[] = [
      {
        asks: ONCE,
        to: HALF_PAST,
        what: "ran then, stays off when only its name changes",
      },
      {
        asks: ONCE,
        off: true,
        to: TUESDAY,
        what: "was paused, stays off when only its name changes",
      },
      {
        asks: DATE,
        to: { ...DATE, time: "08:30" },
        what: "ran then on its date, stays off when only its name changes",
      },
      {
        asks: TUESDAY,
        next: at(8, 10),
        to: HALF_PAST,
        what: "ran then, runs again when it gets a third time",
      },
      {
        asks: HALF_PAST,
        next: at(14, 8, 30),
        to: HALF_PAST,
        what: "ran then, runs again when it gets the same time",
      },
    ];

    it.each(moved)(
      "one that got another time and $what",
      async ({ asks, next, off = false, to }) => {
        const seen = asks.date === undefined ? ONCE : DATE;
        const d = await setup(seen);
        const { schedule: shown } = d.opened;
        await d.save({ enabled: !off, schedule: to }, at(7, 8));
        await d.clock(at(7, 8, 31));
        const before = await d.ran();
        expect(before).toStrictEqual(off ? [] : [at(7, 8, 30)]);
        // The form always sends the list of times, even of one. Both are compared as they are saved.
        const saved = await d.save(
          {
            name: RENAMED,
            schedule: { ...asks, times: [asks.time] },
            wasEnabled: true,
            wasSchedule: { ...shown, times: [shown.time] },
          },
          at(7, 8, 32)
        );
        expect(saved).toMatchObject({
          enabled: next !== undefined,
          name: RENAMED,
        });
        expect(saved.nextAt).toBe(next);
        await expect(d.clock(BEFORE_THE_CLOCK)).resolves.toBeUndefined();
        await expect(d.ran()).resolves.toStrictEqual(before);
      },
      60_000
    );

    it.each([
      { change: { wasEnabled: false }, who: "whoever sees it off" },
      { change: {}, who: "a page that doesn't say what it saw" },
    ])(
      "refuses to turn on one whose date passed, to $who",
      async ({ change }) => {
        const d = await setup(DATE);
        await d.clock(JUST_AFTER);
        await expect(d.save(change, LATER)).rejects.toBeInstanceOf(Refusal);
        await expect(d.row()).resolves.toMatchObject({ enabled: false });
      },
      60_000
    );

    it.each([
      { saw: true, schedule: WEEKLY, what: "off when someone paused it" },
      { saw: false, schedule: ONCE, what: "on when someone turned it on" },
    ])(
      "stays $what since, and only its time changes",
      async ({ saw, schedule }) => {
        const d = await setup(schedule);
        await d.save({ enabled: !saw }, at(7, 8));
        const change = { schedule: { ...schedule, time: "10:00" } };
        await expect(
          d.save({ ...change, enabled: saw, wasEnabled: saw }, at(7, 8))
        ).resolves.toMatchObject({ ...change, enabled: !saw });
      },
      60_000
    );

    it.each([
      { change: { name: RENAMED }, next: at(14, 9), what: "name" },
      { change: { schedule: TWICE }, next: at(7, 14), what: "times" },
    ])(
      "stays on, and its run goes on, when someone turned it on since and only its $what changes",
      async ({ change, next }) => {
        const d = await setup(WEEKLY);
        await d.save({ enabled: false }, at(7, 8));
        await d.save({ enabled: true, wasEnabled: false }, at(7, 8));
        const run = await d.clock(JUST_AFTER);
        const before = await d.row();
        await expect(
          d.save({ enabled: false, wasEnabled: false, ...change }, LATER)
        ).resolves.toMatchObject({ ...change, enabled: true, nextAt: next });
        await expect(d.row()).resolves.toStrictEqual({
          ...before,
          name: change.name ?? before?.name,
        });
        await expect(d.reply(run)).resolves.toBe("pending");
      },
      60_000
    );

    it.each([
      { prompt: PROMPT.toUpperCase(), what: "its capital letters" },
      { prompt: PROMPT.replace(" open", "  open"), what: "a space inside it" },
    ])(
      "ends a run when the request changes only $what",
      async ({ prompt }) => {
        const d = await setup(WEEKLY);
        const run = await d.clock(JUST_AFTER);
        await expect(d.reply(run)).resolves.toBe("pending");
        await d.save({ prompt, wasEnabled: true }, LATER);
        await expect(d.reply(run)).resolves.toBe("refused");
        await expect(d.row()).resolves.toMatchObject({ revision: 1 });
      },
      60_000
    );

    it("saves as off, and without ending its run, one from before full schedules that was marked on", async () => {
      const d = await setup(WEEKLY);
      await pool.query("UPDATE routines SET schedule = NULL WHERE id = $1", [
        d.id,
      ]);
      const [shown] = await store.list(d.person);
      expect(shown).toMatchObject({ enabled: false });
      const run = await d.byHand(JUST_BEFORE);
      await expect(
        d.save(
          { enabled: false, name: RENAMED, wasEnabled: shown?.enabled },
          LATER
        )
      ).resolves.toMatchObject({ enabled: false, schedule: WEEKLY });
      await expect(d.row()).resolves.toStrictEqual({
        enabled: false,
        name: RENAMED,
        revision: 0,
      });
      await expect(d.reply(run)).resolves.toBe("pending");
    }, 60_000);
  }
);
