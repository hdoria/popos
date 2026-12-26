// What someone had under way with the agents when they are removed or leave (docs/postgres-person-exit.md), through the
// server's own pages on PostgreSQL: their replies end once that committed, the calls made for them are dropped and the
// next in the queue takes the place. Nobody else's reply ends with them. The provider is the test's own: a call waits
// until the test answers it or the server drops it.
import { once } from "node:events";
import { existsSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { AgentService, ReplyOutcome } from "../src/core/ai/service";
import { PostgresAdministration } from "../src/core/postgres/administration";
import { PostgresAgents } from "../src/core/postgres/agents";
import { PostgresChannels } from "../src/core/postgres/channels";
import { PostgresPeople } from "../src/core/postgres/people";
import { PostgresRoutines } from "../src/core/postgres/routines";
import { PostgresChatPages } from "../src/server/postgres-chat";
import { servePeople } from "../src/server/postgres-people";
import type { AgentLimits } from "../src/shared/agents";
import { L } from "../src/shared/lang";
import type { Routine } from "../src/shared/types";
import { openPage, waitFor } from "./helpers/postgres-page";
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

const { owner } = FIXTURE;
const said = (text: string): ReplyOutcome => ({
  cut: false,
  ok: true,
  text,
  tokens: 1,
});
const using = (name: string, args: unknown): ReplyOutcome => ({
  calls: [{ arguments: JSON.stringify(args), name }],
  continuation: { callIds: ["call_1"], items: [] },
  cut: false,
  ok: true,
  text: "",
  tokens: 1,
});

interface Call {
  answer: (outcome: ReplyOutcome) => void;
  dropped: () => boolean;
  text: string;
}

// Both ways out, as a page asks for them.
const ways = [
  {
    exit: async (pages: { mine: Page; theirs: Page }, id: string) => {
      await pages.mine.call("removePerson", { id });
    },
    how: "are removed",
    kind: "person.removed",
    // What becomes of a reply in their private conversation, which stays until the owner purges it.
    inPrivate: ["cancelled"],
    question: ["expired"],
  },
  {
    // Answered on their own page, whose line ends with it.
    exit: async (pages: { mine: Page; theirs: Page }) => {
      await pages.theirs.call("leave");
    },
    how: "leave",
    kind: "person.left",
    inPrivate: [],
    question: [],
  },
];

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "the replies of someone removed, on PostgreSQL",
  () => {
    let root = "";
    let alpha: ProofInstallation;
    // With the migration credentials, for looking from outside the application.
    let sql: Pool;
    let made = 0;
    const stops: (() => Promise<void>)[] = [];

    beforeAll(async () => {
      root = mkdtempSync(path.join(tmpdir(), "pg-removed-replies-"));
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("An installation is needed");
      }
      alpha = first;
      sql = new Pool(connection(alpha, "admin"));
    }, 300_000);

    afterEach(async () => {
      await Promise.all(
        stops.splice(0).map(async (stop) => {
          await stop();
        })
      );
      // What a case that failed left open would take the places of the next.
      await sql.query(
        "UPDATE agent_replies SET status = 'cancelled', reason = NULL, finished_at = 1 WHERE status IN ('pending', 'running')"
      );
    });

    afterAll(async () => {
      await sql?.end();
      if (existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      if (root !== "") {
        discardRevocations(defaultRevocations(root));
      }
    }, 120_000);

    const server = async (limits: Partial<AgentLimits> = {}) => {
      const pool = await startInstallation(alpha);
      const calls: Call[] = [];
      const service: AgentService = {
        model: "test",
        reply: async ({ input }, signal) =>
          // oxlint-disable-next-line promise/avoid-new -- a call ends when the test or the server says so
          await new Promise<ReplyOutcome>((resolve) => {
            signal.addEventListener("abort", () => {
              resolve({ ok: false, reason: "timeout" });
            });
            calls.push({
              answer: resolve,
              dropped: () => signal.aborted,
              text: input.at(-1)?.text ?? "",
            });
          }),
      };
      const people = new PostgresPeople(pool);
      const admin = new PostgresAdministration(pool);
      const pages = new PostgresChatPages(pool, revocationsOf(alpha), {
        agents: { limits, service },
        installation: { name: "Pomar" },
      });
      servePeople(pages, pool);
      const routines = new PostgresRoutines(pool);
      await pages.start();
      const { chat, replies } = pages;
      const agents = new PostgresAgents(pool, chat);
      // The server's sign-in, in short: whom the header names.
      const http = createServer((req, res) => {
        const answer = async (): Promise<void> => {
          const who = await people.person(String(req.headers["x-person"]));
          if (who === undefined) {
            res.writeHead(401).end();
            return;
          }
          pages.handle(
            req,
            res,
            new URL(req.url ?? "/", "http://127.0.0.1"),
            who
          );
        };
        void answer();
      });
      http.listen(0, "127.0.0.1");
      await once(http, "listening");
      // oxlint-disable-next-line no-unsafe-type-assertion -- it listens on a port, never on a pipe
      const { port } = http.address() as AddressInfo;
      const opened: Page[] = [];
      stops.push(async () => {
        for (const page of opened) {
          page.close();
        }
        for (const call of calls) {
          call.answer(said("Too late"));
        }
        await pages.stop();
        http.closeAllConnections();
        http.close();
        await pool.end();
      });

      made += 1;
      const handle = `keeper-${made}`;
      const { id: agent } = await agents.create(owner, {
        handle,
        name: handle,
      });
      const channel = await new PostgresChannels(pool, chat).createChannel(
        { id: owner },
        { agentIds: [agent], name: `calls-${made}` }
      );
      const newcomer = async (role: "admin" | "member" = "member") => {
        const { code } = await admin.createInvite(owner, { role });
        made += 1;
        const joined = await people.join(code, `Person ${made}`);
        if ("error" in joined) {
          throw new Error(joined.error);
        }
        return joined.person.id;
      };
      const enter = async (id: string): Promise<Page> => {
        const page = await openPage(`http://127.0.0.1:${port}`, {
          "x-person": id,
        });
        opened.push(page);
        return page;
      };
      return {
        admin,
        agent,
        call: async (text: string): Promise<Call> => {
          const its = (): Call | undefined =>
            calls.find((call) => call.text.includes(text));
          await waitFor(`the call for ${text}`, () => its() !== undefined);
          const call = its();
          if (call === undefined) {
            throw new Error(`No call for ${text}`);
          }
          return call;
        },
        // Which of these the provider was asked, in that order.
        called: (...texts: string[]): string[] =>
          calls.flatMap((call) =>
            texts.filter((text) => call.text.includes(text))
          ),
        channel,
        dm: async (person: string): Promise<string> => {
          const { id } = await agents.openDm(person, agent);
          return id;
        },
        enter,
        newcomer,
        replies,
        routines,
        run: async (person: string, routine: Routine): Promise<void> => {
          await chat.runRoutine({ id: person }, routine.id);
        },
        send: async (
          id: string,
          conversationId: string,
          text: string
        ): Promise<void> => {
          await chat.sendMessage({ id }, { conversationId, text });
        },
        sendInChannel: async (id: string, text: string): Promise<void> => {
          await chat.sendMessage(
            { id },
            { conversationId: channel, text: `@${handle} ${text}` }
          );
        },
      };
    };

    // How this person's replies in a conversation stand, the oldest first.
    const statuses = async (
      person: string,
      conversationId: string
    ): Promise<string[]> => {
      const { rows } = await sql.query<{ status: string }>(
        `SELECT status FROM agent_replies WHERE requested_by = $1 AND conversation_id = $2 ORDER BY created_at, id`,
        [person, conversationId]
      );
      return rows.map(({ status }) => status);
    };
    const decisions = async (
      person: string,
      table: "agent_questions" | "tool_approvals"
    ): Promise<string[]> => {
      const { rows } = await sql.query<{ status: string }>(
        `SELECT status FROM ${table} WHERE requested_by = $1`,
        [person]
      );
      return rows.map(({ status }) => status);
    };
    const posted = async (text: string): Promise<number | null> => {
      const { rowCount } = await sql.query(
        "SELECT 1 FROM messages WHERE author_kind = 'agent' AND text = $1",
        [text]
      );
      return rowCount;
    };

    it.each(ways)(
      "ends their replies at once when they $how, for the next in the queue, and nobody else's",
      async ({ exit, inPrivate }) => {
        const s = await server({ running: 2 });
        const [leaving, mate, next] = [
          await s.newcomer(),
          await s.newcomer(),
          await s.newcomer(),
        ];
        const dm = await s.dm(leaving);
        const nextDm = await s.dm(next);
        const pages = {
          mine: await s.enter(owner),
          theirs: await s.enter(leaving),
        };
        await s.send(leaving, dm, "In private");
        const theirs = await s.call("In private");
        await s.sendInChannel(mate, "From the other one");
        const other = await s.call("From the other one");
        // Both places are taken: these wait.
        await s.sendInChannel(leaving, "Never sent");
        await s.send(next, nextDm, "Next in the queue");
        await expect(statuses(leaving, s.channel)).resolves.toStrictEqual([
          "pending",
        ]);

        await exit(pages, leaving);
        expect(theirs.dropped()).toBeTruthy();
        await expect(statuses(leaving, dm)).resolves.toStrictEqual(inPrivate);
        await expect(statuses(leaving, s.channel)).resolves.toStrictEqual([
          "cancelled",
        ]);
        await waitFor("their page to close", () => pages.theirs.ended());

        // The place goes on before anyone else's call ends.
        const waited = await s.call("Next in the queue");
        expect(other.dropped()).toBeFalsy();
        other.answer(said(`For the other one ${s.channel}`));
        waited.answer(said(`For the next one ${s.channel}`));
        await s.replies.idle();
        await expect(statuses(mate, s.channel)).resolves.toStrictEqual([
          "done",
        ]);
        await expect(statuses(next, nextDm)).resolves.toStrictEqual(["done"]);
        await expect(posted(`For the other one ${s.channel}`)).resolves.toBe(1);
        await expect(posted(`For the next one ${s.channel}`)).resolves.toBe(1);
        expect(
          s.called(
            "In private",
            "From the other one",
            "Never sent",
            "Next in the queue"
          )
        ).toStrictEqual([
          "In private",
          "From the other one",
          "Next in the queue",
        ]);
      },
      60_000
    );

    it.each(ways)(
      "drops no call when they $how and that fails to be written",
      async ({ exit, kind }) => {
        const s = await server();
        const leaving = await s.newcomer();
        const dm = await s.dm(leaving);
        const pages = {
          mine: await s.enter(owner),
          theirs: await s.enter(leaving),
        };
        await s.send(leaving, dm, "Still mine");
        const call = await s.call("Still mine");
        await sql.query(
          `ALTER TABLE activity ADD CONSTRAINT fail_exit CHECK (kind <> '${kind}') NOT VALID`
        );
        try {
          await expect(exit(pages, leaving)).rejects.toThrow(
            L("server.postgresChat.couldntAnswerTryAgain")
          );
        } finally {
          await sql.query("ALTER TABLE activity DROP CONSTRAINT fail_exit");
        }
        expect(call.dropped()).toBeFalsy();
        await expect(statuses(leaving, dm)).resolves.toStrictEqual(["running"]);
        call.answer(said(`Written after all ${dm}`));
        await s.replies.idle();
        await expect(statuses(leaving, dm)).resolves.toStrictEqual(["done"]);
        await expect(posted(`Written after all ${dm}`)).resolves.toBe(1);
      },
      60_000
    );

    it.each(ways)(
      "leaves a run of their channel's routine to whoever started it when they $how",
      async ({ exit }) => {
        const s = await server();
        const leaving = await s.newcomer("admin");
        const pages = {
          mine: await s.enter(owner),
          theirs: await s.enter(leaving),
        };
        const routine = await s.routines.save(leaving, {
          agentId: s.agent,
          conversationId: s.channel,
          enabled: true,
          name: "Calls",
          prompt: "Sum up the open calls",
          schedule: { days: [1], time: "09:00" },
          scope: "channel",
        });
        await s.run(owner, routine);
        const mine = await s.call("Sum up the open calls");
        await s.run(leaving, routine);
        await waitFor(
          "both runs to be sent",
          () => s.called("Sum up the open calls").length === 2
        );

        await exit(pages, leaving);
        await expect(statuses(leaving, s.channel)).resolves.toStrictEqual([
          "cancelled",
        ]);
        expect(mine.dropped()).toBeFalsy();
        mine.answer(said(`Seven calls ${s.channel}`));
        await s.replies.idle();
        await expect(statuses(owner, s.channel)).resolves.toStrictEqual([
          "done",
        ]);
        await expect(posted(`Seven calls ${s.channel}`)).resolves.toBe(1);
      },
      60_000
    );

    it.each(ways)(
      "leaves nothing waiting for a decision of theirs when they $how, and nobody else's ends",
      async ({ exit, question }) => {
        const s = await server();
        const [leaving, mate] = [await s.newcomer(), await s.newcomer()];
        const dm = await s.dm(leaving);
        const pages = {
          mine: await s.enter(owner),
          theirs: await s.enter(leaving),
        };
        await s.send(leaving, dm, "Make the report");
        const asking = await s.call("Make the report");
        asking.answer(
          using("ask_question", { choices: ["May", "June"], question: "When?" })
        );
        for (const [person, text] of [
          [leaving, "Open a room"],
          [mate, "Open another"],
        ] as const) {
          // oxlint-disable-next-line no-await-in-loop -- in this order
          await s.sendInChannel(person, text);
          // oxlint-disable-next-line no-await-in-loop -- in this order
          const call = await s.call(text);
          call.answer(
            using("create_channel", {
              name: `room-${(made += 1)}`,
              topic: null,
            })
          );
        }
        await s.replies.idle();
        await expect(
          decisions(leaving, "agent_questions")
        ).resolves.toStrictEqual(["open"]);
        await expect(
          decisions(leaving, "tool_approvals")
        ).resolves.toStrictEqual(["pending"]);

        await exit(pages, leaving);
        await expect(
          decisions(leaving, "agent_questions")
        ).resolves.toStrictEqual(question);
        await expect(
          decisions(leaving, "tool_approvals")
        ).resolves.toStrictEqual(["expired"]);
        await expect(decisions(mate, "tool_approvals")).resolves.toStrictEqual([
          "pending",
        ]);
      },
      60_000
    );
  }
);
