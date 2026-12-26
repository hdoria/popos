// What routines ran before the messages an opening brings (docs/postgres-opening.md, "Older runs"), on PostgreSQL: the
// opening keeps each routine's last run, and the rest comes in stretches to whoever reads its conversation.
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { olderMessages } from "../src/core/postgres/history";
import { openingFor } from "../src/core/postgres/opening";
import { Refusal } from "../src/core/postgres/refusal";
import { routineRuns, RUNS } from "../src/core/postgres/routine-history";
import type { PostgresMethod } from "../src/server/postgres-chat";
import { serveRoutines } from "../src/server/postgres-routines";
import type { Method } from "../src/shared/rpc";
import type { Message } from "../src/shared/types";
import {
  FIRST_INVITE,
  seedOpening,
  VIEWERS,
} from "./helpers/postgres-opening-fixture";
import type { Who } from "./helpers/postgres-opening-fixture";
import {
  cleanProof,
  connection,
  defaultRevocations,
  discardRevocations,
  loadProof,
  prepareProof,
  startInstallation,
} from "./helpers/postgres-proof";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// After the first invite: everyone reads the channels from there on.
const START = FIRST_INVITE + DAY;
const LAST_RUNS = 14;

interface Runs {
  // Answered in the thread of the request, unless it found nothing new.
  answered?: boolean;
  by?: string;
  count: number;
  every?: number;
  from?: number;
  routine: string;
  where: string;
}

const asked = (messages: Message[], routine?: string): string[] =>
  messages
    .filter(
      ({ author }) =>
        author.kind === "routine" &&
        (routine === undefined || author.id === routine)
    )
    .map(({ id }) => id);
const names = (routine: string, first: number, last: number): string[] =>
  Array.from({ length: last - first + 1 }, (_, i) => `${routine}-${first + i}`);

// Of 20 runs, those from the first invite on, and all of them.
const recent = (id: string): string[] => names(id, 11, 20);
const all = (id: string): string[] => names(id, 1, 20);

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "the runs of routines from before an opening's messages, on PostgreSQL",
  () => {
    let root = "";
    let admin: Pool;
    let app: Pool;

    beforeAll(async () => {
      root = path.join(
        mkdtempSync(path.join(tmpdir(), "pg-routine-history-")),
        "proof"
      );
      mkdirSync(root);
      await prepareProof(root);
      const [alpha] = loadProof(root);
      if (alpha === undefined) {
        throw new Error("An installation is needed");
      }
      admin = new Pool(connection(alpha, "admin"));
      admin.on("error", () => {});
      app = await startInstallation(alpha);
    }, 300_000);

    // In the opening, and in the runs from before it.
    const seenBy = async (id: Who): Promise<string[][]> => {
      const { messages } = await routineRuns(app, id, { from: 0 });
      return [asked(await open(id)), asked(messages).toSorted()];
    };

    beforeEach(async () => {
      await seedOpening(admin, 7);
      await admin.query("DELETE FROM messages");
      await admin.query("DELETE FROM routines");
    });

    afterAll(async () => {
      await app?.end();
      await admin?.end();
      if (existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      if (root !== "") {
        discardRevocations(defaultRevocations(root));
      }
    }, 120_000);

    const routine = async (
      id: string,
      where: string,
      agent = "scribe",
      lastAt: number | null = START
    ): Promise<void> => {
      await admin.query(
        `INSERT INTO routines (id, name, agent_id, conversation_id, owner, scope, prompt, days, time, enabled, last_at, created_at)
         VALUES ($1, $1, $2, $3, 'owner', 'channel', 'Look', '[1]', '08:00', true, $4, 1)`,
        [id, agent, where, lastAt]
      );
    };
    // `routine`-1 is the oldest.
    const ran = async ({
      answered = true,
      by = "scribe",
      count,
      every = HOUR,
      from = START,
      routine: id,
      where,
    }: Runs): Promise<void> => {
      const values = [id, where, count, from, every];
      await admin.query(
        `INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at)
         SELECT $1 || '-' || i, $2, 'routine', $1, 'Look', $4::bigint + (i - 1) * $5::bigint FROM generate_series(1, $3::int) i`,
        values
      );
      if (answered) {
        await admin.query(
          `INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at, thread_id)
           SELECT $1 || '-' || i || '-answer', $2, 'agent', $6, 'Found it', $4::bigint + (i - 1) * $5::bigint + 10, $1 || '-' || i
             FROM generate_series(1, $3::int) i`,
          [...values, by]
        );
      }
      await admin.query(
        `INSERT INTO agent_replies (id, agent_id, conversation_id, request_id, requested_by, thread_id, status, answer_id, created_at, finished_at)
         SELECT $1 || '-' || i || '-reply', $6, $2, $1 || '-' || i, 'owner', $1 || '-' || i, 'done',
                CASE WHEN $7 THEN $1 || '-' || i || '-answer' END, $4::bigint + (i - 1) * $5::bigint, $4::bigint + (i - 1) * $5::bigint + 10
           FROM generate_series(1, $3::int) i`,
        [...values, by, answered]
      );
    };
    const talk = async (
      where: string,
      count: number,
      from: number
    ): Promise<void> => {
      await admin.query(
        `INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at)
         SELECT 'talk-' || $1 || '-' || i, $1, 'person', 'owner', 'talk ' || i, $3::bigint + i FROM generate_series(1, $2::int) i`,
        [where, count, from]
      );
    };
    const open = async (id: Who): Promise<Message[]> => {
      const { messages } = await openingFor(app, { id });
      return messages;
    };

    it("opens with each routine's last run, however old, and leaves the rest to the older pages", async () => {
      await routine("hourly", "general");
      await routine("rare", "general", "planner");
      await ran({ by: "planner", count: 2, routine: "rare", where: "general" });
      await ran({
        count: 300,
        from: START + DAY,
        routine: "hourly",
        where: "general",
      });
      await talk("general", 95, START + DAY + 300 * HOUR);
      const opening = await openingFor(app, { id: "member" });
      // The threads of the newest 100 replies come whole, as before. The rare one is from long before them.
      expect(asked(opening.messages)).toStrictEqual([
        "rare-2",
        ...names("hourly", 201, 300),
      ]);
      expect(opening.messages.map((m) => m.id)).toContain("rare-2-answer");
      // The page is 5 runs under the 95 lines: whole from there on, and the older ones come going up from it.
      const { since = {} } = opening;
      expect(since).toStrictEqual({ general: START + DAY + 295 * HOUR });
      const page = await olderMessages(
        app,
        { id: "member" },
        { before: since.general ?? 0, conversationId: "general" }
      );
      expect(asked(page.messages)).toStrictEqual(names("hourly", 196, 295));
      expect(page.messages).toHaveLength(200);
    });

    it("opens with the page's runs and no more, when none of them had anything to say", async () => {
      await routine("hourly", "general");
      await ran({
        answered: false,
        count: 300,
        routine: "hourly",
        where: "general",
      });
      expect(asked(await open("member"))).toStrictEqual(
        names("hourly", 201, 300)
      );
      await talk("general", 120, START + 300 * HOUR);
      expect(asked(await open("member"))).toStrictEqual(["hourly-300"]);
    });

    it("says how it went only of the runs it brings, to whoever they ran for", async () => {
      await routine("hourly", "general");
      await ran({ count: 300, routine: "hourly", where: "general" });
      const mine = await openingFor(app, { id: "owner" });
      expect(
        mine.boardReplies.map((r) => r.requestId).toSorted()
      ).toStrictEqual(names("hourly", 201, 300).toSorted());
      const theirs = await openingFor(app, { id: "member" });
      expect(theirs.boardReplies).toStrictEqual([]);
    });

    it("finds the last run of a routine that moved where it ran before, only for whoever reads both", async () => {
      await routine("moved", "general");
      await ran({
        answered: false,
        count: 3,
        routine: "moved",
        where: "ops",
      });
      await talk("ops", 120, START + DAY);
      expect(asked(await open("member"))).toStrictEqual(["moved-3"]);
      expect(asked(await open("peer"))).toStrictEqual([]);
      const { messages } = await routineRuns(app, "peer", { from: 0 });
      expect(messages).toStrictEqual([]);
      // Once it runs in its new place, that one is the last.
      await admin.query(
        "INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at) VALUES ('moved-4', 'general', 'routine', 'moved', 'Look', $1)",
        [START + 2 * DAY]
      );
      expect(asked(await open("member"))).toStrictEqual(["moved-4"]);
    });

    it("finds the last run of a routine that went to another conversation and came back", async () => {
      await routine("back", "general", "scribe", START + 2 * DAY);
      await ran({
        answered: false,
        count: 2,
        routine: "back",
        where: "general",
      });
      await admin.query(
        "INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at) VALUES ('back-3', 'ops', 'routine', 'back', 'Look', $1)",
        [START + 2 * DAY]
      );
      await talk("general", 120, START + 3 * DAY);
      await talk("ops", 120, START + 3 * DAY);
      expect(asked(await open("member"))).toStrictEqual(["back-3"]);
      // Whoever doesn't read there has the last one they read.
      expect(asked(await open("peer"))).toStrictEqual(["back-2"]);
    });

    it("tells nothing of someone else's personal routine, nor of one that moved out of sight", async () => {
      await routine("personal", "general");
      await routine("away", "project-x");
      await admin.query(
        "UPDATE routines SET scope = 'me' WHERE id = 'personal'"
      );
      await ran({
        answered: false,
        count: 3,
        routine: "personal",
        where: "general",
      });
      await ran({ answered: false, count: 3, routine: "away", where: "ops" });
      await talk("general", 120, START + DAY);
      await talk("ops", 120, START + DAY);
      // The owner doesn't read #project-x, and the member's is there but the personal one isn't theirs.
      await expect(seenBy("owner")).resolves.toStrictEqual([
        ["personal-3"],
        names("personal", 1, 3),
      ]);
      await expect(seenBy("member")).resolves.toStrictEqual([
        ["away-3"],
        names("away", 1, 3),
      ]);
      await expect(seenBy("peer")).resolves.toStrictEqual([[], []]);
    });

    it("brings nothing of a routine that never ran, or of one that was deleted", async () => {
      await routine("new", "general", "scribe", null);
      await ran({
        answered: false,
        count: 30,
        routine: "deleted",
        where: "general",
      });
      await talk("general", 120, START + 2 * DAY);
      expect(asked(await open("owner"))).toStrictEqual([]);
      const { messages, since } = await routineRuns(app, "owner", { from: 0 });
      expect({ messages, since }).toStrictEqual({ messages: [], since: 0 });
    });

    it("walks back over more runs than fit, each once with its thread, never splitting a millisecond", async () => {
      await routine("hourly", "general");
      await routine("twin", "ops", "planner");
      await ran({ count: 40, routine: "hourly", where: "general" });
      // At the same times, in another conversation.
      await ran({ by: "planner", count: 40, routine: "twin", where: "ops" });
      await talk("general", 120, START + 90 * HOUR);
      const from = START + 5 * HOUR;
      const seen: string[] = [];
      const counts: number[] = [];
      let before: number | undefined;
      do {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each stretch starts where the last one ended
        const got = await routineRuns(app, "member", { before, from }, 15);
        expect(got.messages).toHaveLength(asked(got.messages).length * 2);
        // The first one also brings the last runs of each, which a later stretch brings in its turn.
        const stretch = asked(got.messages.filter((m) => m.at >= got.since));
        counts.push(stretch.length);
        seen.push(...stretch);
        expect(got.since).toBeLessThan(before ?? Infinity);
        before = got.since;
      } while (before > from);
      // Fifteen would cut a pair in half: both come.
      expect(counts).toStrictEqual([16, 16, 16, 16, 6]);
      expect(seen.toSorted()).toStrictEqual(
        [...names("hourly", 6, 40), ...names("twin", 6, 40)].toSorted()
      );
      expect(RUNS).toBe(500);
    });

    it("adds the last runs of each routine to the first stretch alone, however old", async () => {
      await routine("weekly", "general");
      await routine("hourly", "ops");
      await ran({
        count: 20,
        every: 7 * DAY,
        routine: "weekly",
        where: "general",
      });
      const now = START + 150 * DAY;
      await ran({ count: 5, from: now, routine: "hourly", where: "ops" });
      const first = await routineRuns(app, "owner", { from: now });
      expect(asked(first.messages, "weekly")).toStrictEqual(
        names("weekly", 20 - LAST_RUNS + 1, 20)
      );
      expect(asked(first.messages, "hourly")).toStrictEqual(
        names("hourly", 1, 5)
      );
      expect(first.since).toBe(now);
      expect(first.replies).toHaveLength(LAST_RUNS + 5);
      const next = await routineRuns(app, "owner", {
        before: now,
        from: START + 126 * DAY,
      });
      expect(asked(next.messages)).toStrictEqual(names("weekly", 19, 20));
    });

    it("gives each person only the runs they read: not another's channel or conversation, nor from before the first invite", async () => {
      const early = FIRST_INVITE - 10 * HOUR;
      const places = {
        "dm-member": "in-dm",
        general: "open",
        ops: "in-ops",
        "project-x": "in-project",
      };
      for (const [where, id] of Object.entries(places)) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one connection
        await routine(id, where);
        // oxlint-disable-next-line eslint/no-await-in-loop -- one connection
        await ran({ count: 20, from: early, routine: id, where });
      }
      const reads: Record<Who, string[]> = {
        admin: [...recent("open"), ...recent("in-project")],
        member: [
          ...all("in-dm"),
          ...recent("open"),
          ...recent("in-ops"),
          ...recent("in-project"),
        ],
        owner: [...all("open"), ...all("in-ops")],
        peer: recent("open"),
      };
      for (const who of VIEWERS) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one person after the other
        const got = await routineRuns(app, who, { from: 0 });
        // oxlint-disable-next-line eslint/no-await-in-loop -- one person after the other
        const cut = await routineRuns(app, who, { before: START, from: 0 }, 10);
        const theirs = reads[who].toSorted();
        // Nothing says that there was more: no line, no other message and no time to go on from.
        expect({
          beyond: asked(cut.messages).filter((id) => !theirs.includes(id)),
          lines: got.messages.length,
          replies: got.replies.map((r) => r.requestId).toSorted(),
          runs: asked(got.messages).toSorted(),
          since: got.since,
          who,
        }).toStrictEqual({
          beyond: [],
          lines: theirs.length * 2,
          replies: who === "owner" ? theirs : [],
          runs: theirs,
          since: 0,
          who,
        });
      }
    });

    it("never says with its cursor that runs from before the first invite were left out", async () => {
      await routine("open", "general");
      await ran({
        count: 20,
        from: FIRST_INVITE - 10 * HOUR,
        routine: "open",
        where: "general",
      });
      // The ten a member reads fit in eleven.
      const { since } = await routineRuns(app, "member", { from: 0 }, 11);
      expect(since).toBe(0);
      const owner = await routineRuns(app, "owner", { from: 0 }, 11);
      expect(owner.since).toBeGreaterThan(0);
    });

    it("says nothing of a run by an agent the person no longer sees", async () => {
      await routine("open", "general");
      await ran({ count: 1, routine: "open", where: "general" });
      await admin.query("UPDATE agent_replies SET requested_by = 'member'");
      const before = await routineRuns(app, "member", { from: 0 });
      expect(before.replies.map((r) => r.requestId)).toStrictEqual(["open-1"]);
      await admin.query(
        `UPDATE people SET access = '{"mode":"picked","channels":["general"],"agents":[]}' WHERE id = 'member'`
      );
      const after = await routineRuns(app, "member", { from: 0 });
      expect(after.replies).toStrictEqual([]);
      expect(asked(after.messages)).toStrictEqual(["open-1"]);
    });

    it("refuses whoever was removed, and never follows a thread into another conversation", async () => {
      await routine("open", "general");
      await ran({ count: 1, routine: "open", where: "general" });
      await admin.query(
        "INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at, thread_id) VALUES ('stray', 'project-x', 'person', 'member', 'confidential', $1, 'open-1')",
        [START + 1]
      );
      const { messages } = await routineRuns(app, "peer", { from: 0 });
      expect(messages.map((m) => m.id)).toStrictEqual([
        "open-1",
        "open-1-answer",
      ]);
      await admin.query("UPDATE people SET suspended_at = 1 WHERE id = 'peer'");
      await expect(routineRuns(app, "peer", { from: 0 })).rejects.toThrow(
        /no longer here|não está mais aqui/iu
      );
    });

    it("answers the page's call for who is signed in, and refuses one that isn't in shape", async () => {
      await routine("open", "general");
      await routine("in-project", "project-x");
      await ran({ count: 2, routine: "open", where: "general" });
      await ran({ count: 2, routine: "in-project", where: "project-x" });
      const methods = new Map<Method, PostgresMethod>();
      serveRoutines(
        {
          chat: {
            runRoutine: async () => {
              await Promise.resolve();
              throw new Error("Not here");
            },
          },
          register: (method, answer) => {
            methods.set(method, answer);
          },
          tell: () => {},
        },
        app
      );
      const answer = methods.get("routineRuns");
      if (answer === undefined) {
        throw new Error("It isn't served");
      }
      const ask = async (params: unknown): Promise<unknown> =>
        await answer({
          now: START,
          params,
          person: { about: "", id: "peer", name: "", role: "member" },
        });
      await expect(ask({ from: START })).resolves.toMatchObject({
        messages: [
          { id: "open-1" },
          { id: "open-1-answer" },
          { id: "open-2" },
          { id: "open-2-answer" },
        ],
        since: START,
      });
      const most = Number.MAX_SAFE_INTEGER;
      // Null is as good as nothing: it still brings the last runs, however old.
      const late = { from: START + 90 * DAY };
      await expect(ask({ ...late, before: null })).resolves.toStrictEqual(
        await ask(late)
      );
      await expect(ask(late)).resolves.toMatchObject({
        messages: [{ id: "open-1" }, {}, { id: "open-2" }, {}],
      });
      await expect(ask({ before: most, from: -most })).resolves.toMatchObject({
        since: -most,
      });
      const odd = [0.5, most + 1, -most - 1, 1e300, Infinity, Number.NaN];
      const wrong = [
        {},
        { from: "0" },
        ...odd.map((from) => ({ from })),
        ...odd.map((before) => ({ before, from: START })),
      ];
      const refusals = await Promise.all(
        wrong.map(async (params) => {
          try {
            await ask(params);
            return "answered";
          } catch (error) {
            return error instanceof Refusal ? "refused" : "failed";
          }
        })
      );
      expect(refusals).toStrictEqual(wrong.map(() => "refused"));
    });
  }
);
