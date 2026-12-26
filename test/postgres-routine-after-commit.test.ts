// What follows a routine that is saved or deleted (docs/postgres-routines.md, "Changed while it runs"), through the
// server's own pages on PostgreSQL. The calls its runs have with the provider are dropped only once that committed: when
// the commit fails, they go on and are posted. And a deleted routine leaves the list of everyone who reads it. The
// provider is the test's own: a call waits until the test answers it or the server drops it.
import { once } from "node:events";
import { existsSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { AgentService, ReplyOutcome } from "../src/core/ai/service";
import { PostgresAgents } from "../src/core/postgres/agents";
import { PostgresChannels } from "../src/core/postgres/channels";
import { PostgresPeople } from "../src/core/postgres/people";
import { PostgresChatPages } from "../src/server/postgres-chat";
import { L } from "../src/shared/lang";
import type { Routine, RoutineInput } from "../src/shared/types";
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

const { member, owner } = FIXTURE;
// The server's log keeps only the code of what failed.
const FAILURE = "FAIL1";

interface Call {
  answer: (text: string) => void;
  dropped: () => boolean;
}

const newsOf = (page: Page): number =>
  page.events().filter((e) => e.type === "routines_changed").length;

const save = async (page: Page, routine: RoutineInput): Promise<Routine> =>
  await page.call<Routine>("saveRoutine", { routine });
const remove = async (page: Page, id: string): Promise<void> => {
  await page.call("removeRoutine", { id });
};

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "once a routine is saved or deleted, on PostgreSQL",
  () => {
    let root = "";
    let pool: Pool;
    // With the migration credentials, for making a commit fail.
    let sql: Pool;
    let pages: PostgresChatPages;
    let http: Server;
    let boss: Page;
    let mate: Page;
    let made = 0;
    const calls: Call[] = [];
    const logged: string[] = [];

    beforeAll(async () => {
      root = mkdtempSync(path.join(tmpdir(), "pg-routine-commit-"));
      await prepareProof(root);
      const [alpha] = loadProof(root);
      if (alpha === undefined) {
        throw new Error("An installation is needed");
      }
      sql = new Pool(connection(alpha, "admin"));
      sql.on("error", () => {});
      pool = await startInstallation(alpha);
      const service: AgentService = {
        model: "test",
        reply: async (_request, signal) =>
          // oxlint-disable-next-line promise/avoid-new -- a call ends when the test or the server says so
          await new Promise<ReplyOutcome>((resolve) => {
            signal.addEventListener("abort", () => {
              resolve({ ok: false, reason: "timeout" });
            });
            calls.push({
              answer: (text) => {
                resolve({ cut: false, ok: true, text, tokens: 1 });
              },
              dropped: () => signal.aborted,
            });
          }),
      };
      pages = new PostgresChatPages(pool, revocationsOf(alpha), {
        agents: { service },
        installation: { name: "Pomar" },
        log: (line) => {
          logged.push(line);
        },
      });
      await pages.start();
      const people = new PostgresPeople(pool);
      // The server's sign-in, in short: whom the header names.
      http = createServer((req, res) => {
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
      const origin = `http://127.0.0.1:${port}`;
      boss = await openPage(origin, { "x-person": owner });
      mate = await openPage(origin, { "x-person": member });
    }, 300_000);

    afterEach(() => {
      // What a case that failed left open.
      for (const call of calls.splice(0)) {
        call.answer("Too late");
      }
    });

    afterAll(async () => {
      boss?.close();
      mate?.close();
      await pages?.stop();
      http?.closeAllConnections();
      http?.close();
      await pool?.end();
      await sql?.end();
      if (existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      if (root !== "") {
        discardRevocations(defaultRevocations(root));
      }
    }, 120_000);

    // An open channel with an agent, and what a routine of that agent there is saved with.
    const setup = async (): Promise<RoutineInput> => {
      made += 1;
      const agent = await new PostgresAgents(pool, pages.chat).create(owner, {
        handle: `keeper-${made}`,
        name: `Keeper ${made}`,
      });
      const channel = await new PostgresChannels(
        pool,
        pages.chat
      ).createChannel(
        { id: owner },
        { agentIds: [agent.id], name: `calls-${made}` }
      );
      return {
        agentId: agent.id,
        conversationId: channel,
        // Run by hand only: the clock has no part here.
        enabled: false,
        name: "Calls",
        prompt: "Sum up the open calls",
        schedule: { days: [1], time: "09:00" },
        scope: "channel",
      };
    };

    const changes: {
      change: (input: RoutineInput, id: string) => Promise<unknown>;
      how: string;
    }[] = [
      {
        change: async (_input, id) => {
          await remove(boss, id);
        },
        how: "deleted",
      },
      {
        change: async (input, id) =>
          await save(boss, { ...input, id, prompt: "Sum up every call" }),
        how: "saved with another request",
      },
    ];

    it.each(changes)(
      "drops no call when the routine is $how and that fails to commit",
      async ({ change }) => {
        const input = await setup();
        const { id } = await save(boss, input);
        await boss.call("runRoutine", { id });
        await waitFor("the call to the provider", () => calls.length === 1);
        // When it fires, everything is written, the end of its runs too: only the commit is left.
        await sql.query(`
          CREATE FUNCTION fail_routine() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'routine commit failed' USING ERRCODE = '${FAILURE}'; END $$;
          CREATE CONSTRAINT TRIGGER fail_routine AFTER UPDATE OR DELETE ON routines DEFERRABLE INITIALLY DEFERRED
            FOR EACH ROW EXECUTE FUNCTION fail_routine();
        `);
        logged.length = 0;
        try {
          await expect(change(input, id)).rejects.toThrow(
            L("server.postgresChat.couldntAnswerTryAgain")
          );
        } finally {
          await sql.query(
            "DROP TRIGGER fail_routine ON routines; DROP FUNCTION fail_routine()"
          );
        }
        expect(logged).toStrictEqual([expect.stringContaining(FAILURE)]);
        expect(calls.map((call) => call.dropped())).toStrictEqual([false]);

        calls[0]?.answer("Seven calls wait");
        await pages.replies.idle();
        const { rows } = await pool.query(
          `SELECT r.status, m.text FROM agent_replies r LEFT JOIN messages m ON m.id = r.answer_id
            WHERE r.conversation_id = $1`,
          [input.conversationId]
        );
        expect(rows).toStrictEqual([
          { status: "done", text: "Seven calls wait" },
        ]);
      },
      60_000
    );

    it("tells everyone when a channel's routine is deleted, and only its person when it is their own", async () => {
      const input = await setup();
      const shared = await save(boss, input);
      const own = await save(mate, { ...input, scope: "me" });
      // Asked for after a change, it also comes after the news of it.
      const listed = async (page: Page): Promise<string[]> => {
        const routines = await page.call<Routine[]>("listRoutines");
        return routines
          .filter((r) => r.conversationId === input.conversationId)
          .map((r) => r.id);
      };
      await expect(listed(mate)).resolves.toStrictEqual([shared.id, own.id]);
      const before = newsOf(mate);
      await remove(boss, shared.id);
      await expect(listed(mate)).resolves.toStrictEqual([own.id]);
      expect(newsOf(mate)).toBe(before + 1);

      await expect(listed(boss)).resolves.toStrictEqual([]);
      const quiet = newsOf(boss);
      await remove(mate, own.id);
      await expect(listed(mate)).resolves.toStrictEqual([]);
      expect(newsOf(mate)).toBe(before + 2);
      await expect(listed(boss)).resolves.toStrictEqual([]);
      expect(newsOf(boss)).toBe(quiet);
    }, 60_000);
  }
);
