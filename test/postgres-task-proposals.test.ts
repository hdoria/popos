// A to-do and a routine an agent proposes on PostgreSQL (docs/postgres-agents.md#tools-and-approvals), through signed-in
// pages: what the card shows is what the board or the routines keep, only once whoever asked approves it, once however
// many decide, and by the rule of the screen that makes the same. Nobody else reads it, the team's history says who
// approved it without its words, and it goes with the person. The AI service is the test's own: nothing reaches the
// network. Real PostgreSQL in Docker: only with POSTGRES_PROOF=1.

/* oxlint-disable no-await-in-loop -- one installation is shared: its steps go in order */
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import type { PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { PostgresAdministration } from "../src/core/postgres/administration";
import { openAiService } from "../src/core/postgres/openai-responses";
import type { Transport } from "../src/core/postgres/openai-responses";
import {
  forgetWordsAskedIn,
  forgetWordsOf,
} from "../src/core/postgres/proposal-words";
import { TASK_LIMITS } from "../src/core/postgres/tasks";
import { PostgresChatPages } from "../src/server/postgres-chat";
import { serveMessageEdits } from "../src/server/postgres-message-edits";
import { serveTasks } from "../src/server/postgres-tasks";
import { serveTeamHistory } from "../src/server/postgres-team-history";
import { MEMBER_DEFAULTS } from "../src/shared/administration";
import type { AgentReplyView } from "../src/shared/agents";
import { L } from "../src/shared/lang";
import {
  momentOf,
  PROPOSAL_STATUSES,
  TOOL_NAMES,
} from "../src/shared/tool-approvals";
import type { ToolProposalView } from "../src/shared/tool-approvals";
import {
  MAX_AGENT_ROUTINES,
  MAX_TASK_TITLE,
  MAX_TIMES,
} from "../src/shared/types";
import type {
  ActivityEntry,
  Agent,
  Person,
  Routine,
  Task,
} from "../src/shared/types";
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

const KEY = "fixture-ai-key-that-opens-nothing-1234";
const owner: Person = {
  about: "",
  id: FIXTURE.owner,
  name: "Ana",
  role: "owner",
};
const member: Person = {
  about: "",
  id: FIXTURE.member,
  name: "Bia",
  role: "member",
};
const leaver: Person = {
  about: "",
  id: "person-leaver",
  name: "Caio",
  role: "member",
};
const PEOPLE = new Map([owner, member, leaver].map((p) => [p.id, p]));

interface Asked {
  input: { content: unknown }[];
  instructions: string;
  tools?: { description: string; name: string }[];
}

const proposing = (
  args: unknown,
  name = "create_task"
): Record<string, unknown> => ({
  arguments: JSON.stringify(args),
  call_id: "call_1",
  id: "fc_1",
  name,
  status: "completed",
  type: "function_call",
});
const inWords = (text: string): Record<string, unknown> => ({
  content: [{ text, type: "output_text" }],
  type: "message",
});
const TASK = {
  agent_does_it: true,
  due: "2027-01-15",
  notes: "Ask about:\n- the price\n- the date",
  title: "Call the supplier",
};
const ROUTINE = {
  date: null,
  month_day: null,
  name: "Prices",
  request: "Compare the supplier's prices",
  times: ["17:30", "09:00"],
  weekdays: [5, 1],
};

// What an approval makes in the installation, but for the wiki (postgres-wiki-proposals.test.ts).
const MADE_HERE = ["create_channel", "create_routine", "create_task"] as const;
// The rows of everyEnd once the first four lost their words: all else of them stays, and all of the others.
const emptied = (rows: object[]): object[] =>
  rows.map((row, at) => (at < 4 ? { ...row, args: {} } : row));

// Another one in the same answer.
const SECOND = {
  ...proposing(ROUTINE, "create_routine"),
  call_id: "call_2",
  id: "fc_2",
};

// What the agent says in place of words that call it done.
const notMade = (...keys: string[]): string =>
  keys.map((key) => L(`shared.toolApprovals.${key}`)).join(" ");

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "ok";
}

function proposed(
  p: ToolProposalView | undefined
): Extract<ToolProposalView, { tool: "create_task" }> {
  if (p?.tool !== "create_task") {
    throw new Error("No to-do was proposed");
  }
  return p;
}

function proposedRoutine(
  p: ToolProposalView | undefined
): Extract<ToolProposalView, { tool: "create_routine" }> {
  if (p?.tool !== "create_routine") {
    throw new Error("No routine was proposed");
  }
  return p;
}

const decide = async (
  page: Page,
  id: string,
  decision: "approved" | "refused" = "approved"
): Promise<string> =>
  await refusal(page.call("decideApproval", { decision, id }));

// Approves with these words in place of the agent's.
const decideWith = async (
  page: Page,
  id: string,
  texts: unknown,
  decision: "approved" | "refused" = "approved"
): Promise<string> =>
  await refusal(page.call("decideApproval", { decision, id, texts }));

const heard = (page: Page, type: "routines_changed" | "tasks"): number =>
  page.events().filter((e) => e.type === type).length;
// Whether, of all it has heard since then, the page was told that this request has no card.
const withoutCard = (page: Page, since: number, requestId?: string): boolean =>
  page
    .events()
    .slice(since)
    .some(
      (e) =>
        e.type === "agent_replies" &&
        e.replies.some(
          (r) => r.requestId === requestId && r.proposal === undefined
        )
    );

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "a to-do and a routine an agent proposes on PostgreSQL",
  () => {
    let alpha: ProofInstallation;
    let root = "";
    let sql: Pool;
    let serial = 0;
    const pools: Pool[] = [];
    const running: {
      http: Server;
      list: Page[];
      pages: PostgresChatPages;
    }[] = [];

    const stop = async (one: (typeof running)[number]): Promise<void> => {
      for (const page of one.list) {
        page.close();
      }
      await one.pages.stop();
      one.http.closeAllConnections();
      one.http.close();
    };

    // A server whose AI service proposes `args` to whoever asks for it, with `beside` in the same answer, and answers
    // `after` to anything else.
    const server = async (
      args: unknown = TASK,
      tool:
        | "create_channel"
        | "create_routine"
        | "create_task"
        | "remember" = "create_task",
      {
        after = [inWords("Noted")],
        beside = [],
        ended = "completed",
      }: {
        after?: unknown[];
        beside?: unknown[];
        ended?: "completed" | "incomplete";
      } = {}
    ) => {
      const pool = await startInstallation(alpha);
      pools.push(pool);
      const asked: Asked[] = [];
      const transport: Transport = async (_url, { body }) => {
        // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own request
        const request = JSON.parse(body) as Asked;
        asked.push(request);
        const wants = /a (?:to-do|routine)/u.test(
          JSON.stringify(request.input.at(-1))
        );
        const output = wants ? [...beside, proposing(args, tool)] : after;
        const status = wants ? ended : "completed";
        return {
          json: async () => await Promise.resolve({ output, status }),
          status: 200,
        };
      };
      const service = openAiService({ TUCANO_OPENAI_API_KEY: KEY }, transport);
      if (service === undefined) {
        throw new Error("No such model");
      }
      const pages = new PostgresChatPages(pool, revocationsOf(alpha), {
        agents: { limits: { timeoutMs: 30_000 }, service },
        installation: { name: "Pomar" },
        log: () => {},
      });
      serveMessageEdits(pages, pool);
      serveTasks(pages, pool);
      serveTeamHistory(pages, pool);
      await pages.start();
      // The server's sign-in, in short: whom the header names.
      const http = createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const who = PEOPLE.get(String(req.headers["x-person"]));
        if (who === undefined || !pages.handles(url.pathname)) {
          res.writeHead(401).end();
          return;
        }
        pages.handle(req, res, url, who);
      });
      http.listen(0, "127.0.0.1");
      await once(http, "listening");
      // oxlint-disable-next-line no-unsafe-type-assertion -- it listens on a port, never on a pipe
      const { port } = http.address() as AddressInfo;
      const one = { http, list: [] as Page[], pages };
      running.push(one);
      const settle = async (): Promise<void> => {
        await pages.replies.idle();
        await pages.chat.idle();
      };
      return {
        asked,
        idle: settle,
        page: async (who: Person): Promise<Page> => {
          const page = await openPage(`http://127.0.0.1:${port}`, {
            "x-person": who.id,
          });
          one.list.push(page);
          return page;
        },
        pool,
        // Their message, answered, and what its answer proposed to them.
        say: async (
          page: Page,
          conversationId: string,
          text: string
        ): Promise<ToolProposalView | undefined> => {
          await page.call("sendMessage", { conversationId, text });
          await settle();
          const [last] = await page.call<AgentReplyView[]>("agentReplies", {
            conversationId,
          });
          return last?.proposal;
        },
      };
    };

    // An agent, and this page's own conversation with it.
    const desk = async (boss: Page, page: Page) => {
      const agent = await boss.call<Agent>("createAgent", {
        handle: `desk-${(serial += 1)}`,
        name: `Desk ${serial}`,
      });
      const dm = await page.call<string>("openDm", { agentId: agent.id });
      return { agent, dm };
    };
    const status = async (id: string): Promise<unknown> => {
      const { rows } = await sql.query<{ status: string }>(
        "SELECT status FROM tool_approvals WHERE id = $1",
        [id]
      );
      return rows[0]?.status;
    };
    // The message that asked for it.
    const requestOf = async (id: string): Promise<string | undefined> => {
      const { rows } = await sql.query<{ id: string }>(
        "SELECT r.request_id AS id FROM agent_replies r JOIN tool_approvals t ON t.reply_id = r.id WHERE t.id = $1",
        [id]
      );
      return rows[0]?.id;
    };
    const rowsOf = async (
      ids: string[]
    ): Promise<{ args: object; status: string }[]> => {
      const { rows } = await sql.query<{ args: object; status: string }>(
        "SELECT * FROM tool_approvals WHERE id = ANY($1) ORDER BY array_position($1, id)",
        [ids]
      );
      return rows;
    };
    const said = async (conversationId: string): Promise<string> => {
      const { rows } = await sql.query<{ text: string }>(
        "SELECT text FROM messages WHERE conversation_id = $1 AND author_kind = 'agent' ORDER BY seq DESC LIMIT 1",
        [conversationId]
      );
      return rows[0]?.text ?? "";
    };
    const permit = async (permissions: readonly string[]): Promise<void> => {
      await sql.query("UPDATE member_permissions SET permissions = $1", [
        [...permissions],
      ]);
    };

    // One proposal of this tool for each way it ends without being made: refused, past its time, once they lost the
    // agent, and turned down by the rule of the screen that makes the same. Then one that was made, and two of another
    // agent's: refused, and still waiting.
    const everyEnd = async (tool: (typeof MADE_HERE)[number]) => {
      const day = new Date(Date.now() + 86_400_000).toLocaleDateString("sv-SE");
      const args = {
        create_channel: {
          name: `supplier-${(serial += 1)}`,
          topic: "Prices and dates",
        },
        create_routine: {
          ...ROUTINE,
          date: day,
          times: ["09:00"],
          weekdays: null,
        },
        create_task: TASK,
      };
      const turnedDown = {
        // The one approved before took its name.
        create_channel: "SELECT 1 WHERE $1 <> ''",
        // Its day went by while the card waited.
        create_routine: `UPDATE tool_approvals SET args = jsonb_set(args, '{schedule,date}', '"2020-01-15"') WHERE id = $1`,
        // The board is full.
        create_task: `INSERT INTO tasks (id, owner, title, position, created_at)
          SELECT 'full-' || n, t.requested_by, 'Busy', n, 1 FROM tool_approvals t, generate_series(1, ${TASK_LIMITS.perPerson}) n WHERE t.id = $1`,
      };
      const s = await server(args[tool], tool);
      const boss = await s.page(owner);
      const page = await s.page(member);
      const { agent, dm } = await desk(boss, page);
      const { dm: other } = await desk(boss, page);
      const ask = async (conversationId = dm): Promise<string> => {
        const card = await s.say(page, conversationId, "note a to-do");
        if (card?.tool !== tool) {
          throw new Error("It was not proposed");
        }
        return card.id;
      };
      const refused = await ask();
      await decide(page, refused, "refused");
      const expired = await ask();
      await sql.query(
        "UPDATE tool_approvals SET created_at = 1, expires_at = 2 WHERE id = $1",
        [expired]
      );
      await decide(page, expired);
      const revoked = await ask();
      await permit(["post", "talk_to_agents"]);
      await decide(page, revoked);
      await permit(MEMBER_DEFAULTS);
      const done = await ask();
      await decide(page, done);
      const failed = await ask();
      await sql.query(turnedDown[tool], [failed]);
      await decide(page, failed);
      const others = await ask(other);
      await decide(page, others, "refused");
      const waiting = await ask(other);
      const ids = [refused, expired, revoked, failed, done, others, waiting];
      const rows = await rowsOf(ids);
      expect(rows.map((r) => r.status)).toStrictEqual([
        "refused",
        "expired",
        "revoked",
        "failed",
        "done",
        "refused",
        "pending",
      ]);
      expect(rows.map((r) => Object.keys(r.args).length > 0)).toStrictEqual(
        ids.map(() => true)
      );
      return { agent, boss, dm, ids, page, s };
    };

    beforeAll(async () => {
      root = path.join(mkdtempSync(path.join(tmpdir(), "pg-to-do-")), "proof");
      mkdirSync(root);
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("An installation is needed");
      }
      alpha = first;
      sql = new Pool(connection(alpha, "admin"));
      sql.on("error", () => {});
      await sql.query(
        "INSERT INTO people (id, name, role, created_at) VALUES ($1, $2, 'member', 1)",
        [leaver.id, leaver.name]
      );
    }, 300_000);

    afterEach(async () => {
      for (const one of running.splice(0)) {
        await stop(one);
      }
      await sql.query("DELETE FROM tasks");
      await sql.query("DELETE FROM routines");
      await permit(MEMBER_DEFAULTS);
    }, 60_000);

    afterAll(async () => {
      for (const pool of [...pools, sql]) {
        await pool.end();
      }
      if (existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      discardRevocations(defaultRevocations(root));
    }, 120_000);

    it("keeps on the board exactly what the card showed, only once approved, and tells nobody else", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const page = await s.page(member);
      const { agent, dm } = await desk(boss, page);
      const card = proposed(await s.say(page, dm, "note a to-do for me"));
      const spec = s.asked[0]?.tools?.find((t) => t.name === "create_task");
      expect(spec?.description).toContain(
        `, ${new Date().toLocaleDateString("sv-SE")}.`
      );
      expect(card).toMatchObject({
        byAgent: true,
        due: TASK.due,
        notes: TASK.notes,
        status: "pending",
        title: TASK.title,
      });
      await expect(said(dm)).resolves.toContain(TASK.title);
      await expect(page.call("tasks")).resolves.toStrictEqual([]);

      await expect(decide(page, card.id)).resolves.toBe("ok");
      const [kept, ...rest] = await page.call<Task[]>("tasks");
      expect(rest).toStrictEqual([]);
      expect(kept).toMatchObject({
        agentId: agent.id,
        dueAt: momentOf(TASK.due),
        notes: card.notes,
        title: card.title,
      });
      expect(kept).not.toHaveProperty("conversationId");
      await waitFor("the news of the board", () => heard(page, "tasks") === 1);
      // Asked last, so that news on its way would be here by now.
      await expect(boss.call("tasks")).resolves.toStrictEqual([]);
      expect(heard(boss, "tasks")).toBe(0);

      // The team's history: who approved what of which agent, never its words.
      const entries = await boss.call<ActivityEntry[]>("activity", {
        kind: "agent.proposal",
      });
      expect(entries).toMatchObject([
        {
          detail: { agent: agent.name, tool: "create_task" },
          kind: "agent.proposal",
          personId: member.id,
        },
      ]);
      const { rows } = await sql.query("SELECT * FROM activity");
      expect(JSON.stringify([entries, rows])).not.toContain("supplier");

      // The agent hears what became of it, and does it once she starts it.
      await s.say(page, dm, "thanks");
      expect(s.asked.at(-1)?.instructions).toContain(
        `To-do "${TASK.title}": they approved it and it went to their board.`
      );
      await page.call("startTask", { id: kept?.id });
      await s.say(page, dm, "and?");
      expect(JSON.stringify(s.asked.at(-1)?.input)).toContain("15 de janeiro");
      await expect(page.call("tasks")).resolves.toStrictEqual([]);
    }, 90_000);

    it("makes one to-do however many approve it at once, and none refused, expired or decided by someone else", async () => {
      const s = await server({ title: TASK.title });
      const boss = await s.page(owner);
      const page = await s.page(member);
      const { dm } = await desk(boss, page);
      const decided = L("core.toolApprovals.decided");

      const refused = proposed(await s.say(page, dm, "note a to-do"));
      await expect(decide(boss, refused.id)).resolves.toBe(
        L("core.toolApprovals.notFound")
      );
      await expect(decide(page, refused.id, "refused")).resolves.toBe("ok");
      await expect(decide(page, refused.id)).resolves.toBe(decided);
      const late = proposed(await s.say(page, dm, "note a to-do again"));
      await sql.query(
        "UPDATE tool_approvals SET created_at = 1, expires_at = 2 WHERE id = $1",
        [late.id]
      );
      await decide(page, late.id);
      await expect(status(late.id)).resolves.toBe("expired");
      await expect(page.call("tasks")).resolves.toStrictEqual([]);

      const one = proposed(await s.say(page, dm, "note a to-do at last"));
      const again = await s.page(member);
      const answers = await Promise.all(
        [page, again, page].map(async (p) => await decide(p, one.id))
      );
      expect(answers.toSorted()).toStrictEqual(
        ["ok", decided, decided].toSorted()
      );
      const kept = await page.call<Task[]>("tasks");
      expect(kept).toMatchObject([{ title: TASK.title }]);
      // Nobody was picked, and nothing was said of details or a day.
      for (const none of ["agentId", "notes", "dueAt"]) {
        expect(kept[0]).not.toHaveProperty(none);
      }
    }, 90_000);

    it.each(MADE_HERE)(
      "%s: loses the words of one never made with the message that asked for it, however it ended",
      async (tool) => {
        const { dm, ids, page, s } = await everyEnd(tool);
        const before = await rowsOf(ids);
        const [refused = "", expired = "", revoked = "", failed = ""] = ids;
        const done = ids[4] ?? "";
        for (const id of [done, refused, expired, revoked, failed]) {
          const requestId = await requestOf(id);
          const since = page.events().length;
          await page.call("deleteMessage", { messageId: requestId });
          if (id !== done) {
            await waitFor("the news that takes its card away", () =>
              withoutCard(page, since, requestId)
            );
          }
        }
        await expect(rowsOf(ids)).resolves.toStrictEqual(emptied(before));

        // Nobody sees their cards any more. A page that still had one open hears that it is over, not what it said.
        const shown = await page.call<AgentReplyView[]>("agentReplies", {
          conversationId: dm,
        });
        expect(shown.flatMap((r) => r.proposal?.id ?? [])).toStrictEqual([
          done,
        ]);
        for (const id of [refused, expired, revoked, failed]) {
          await expect(decide(page, id)).resolves.toBe(
            L("core.toolApprovals.decided")
          );
        }
        // The agent is told of the one that was made and of nothing else.
        await s.say(page, dm, "and?");
        const { instructions = "" } = s.asked.at(-1) ?? {};
        expect(instructions.match(/: they approved it/gu)).toHaveLength(1);
        expect(instructions).not.toMatch(
          /undefined|they refused it|it expired|it ended because/u
        );

        // The one still waiting, asked by another message, can still be decided.
        await expect(decide(page, ids.at(-1) ?? "")).resolves.toBe("ok");
      },
      90_000
    );

    it.each(MADE_HERE)(
      "%s: loses the words of one never made with the agent, however it ended, and keeps another agent's",
      async (tool) => {
        const { agent, boss, ids } = await everyEnd(tool);
        const before = await rowsOf(ids);
        await boss.call("archiveAgent", { archived: true, id: agent.id });
        await expect(rowsOf(ids)).resolves.toStrictEqual(before);
        await boss.call("deleteAgent", { id: agent.id });
        await expect(rowsOf(ids)).resolves.toStrictEqual(emptied(before));
      },
      90_000
    );

    it("takes no words of one that waits or was made, nor of a call to a service, however it ended", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const page = await s.page(member);
      const { agent, dm } = await desk(boss, page);
      const { id } = proposed(await s.say(page, dm, "note a to-do"));
      const requestId = (await requestOf(id)) ?? "";
      const ways = {
        agent: async (c: PoolClient) => {
          await forgetWordsOf(c, [agent.id]);
        },
        message: async (c: PoolClient) => {
          await forgetWordsAskedIn(c, requestId);
        },
      };
      const lost: string[] = [];
      const c = await sql.connect();
      try {
        for (const [way, forget] of Object.entries(ways)) {
          for (const tool of [...TOOL_NAMES, "service_propose"]) {
            for (const end of PROPOSAL_STATUSES) {
              await c.query("BEGIN");
              await c.query(
                `UPDATE tool_approvals SET tool = $2, status = $3::text, args = '{"words": "Call the supplier"}',
                        decided_at = CASE WHEN $3::text = 'pending' THEN NULL ELSE 1 END WHERE id = $1`,
                [id, tool, end]
              );
              await forget(c);
              const { rowCount } = await c.query(
                "SELECT 1 FROM tool_approvals WHERE id = $1 AND args = '{}'",
                [id]
              );
              await c.query("ROLLBACK");
              if (rowCount === 1) {
                lost.push(`${way}: ${tool} ${end}`);
              }
            }
          }
        }
      } finally {
        c.release();
      }
      const never = ["refused", "expired", "revoked", "failed", "changed"];
      const here = [
        ...MADE_HERE,
        "create_wiki_page",
        "edit_wiki_page",
        "create_document",
      ];
      expect(lost.toSorted()).toStrictEqual(
        ["agent", "message"]
          .flatMap((way) =>
            here.flatMap((tool) => never.map((end) => `${way}: ${tool} ${end}`))
          )
          .toSorted()
      );
    }, 90_000);

    it("keeps the words they changed on the card, tells the agent only that they changed, and nobody else what they say", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const page = await s.page(member);
      const { agent, dm } = await desk(boss, page);
      const card = proposed(await s.say(page, dm, "note a to-do for me"));
      expect(card.editable).toStrictEqual({
        args: {
          byAgent: true,
          due: TASK.due,
          notes: TASK.notes,
          title: TASK.title,
        },
        tool: "create_task",
      });

      const texts = { notes: "Mind the pears", title: "Call the orchard" };
      await expect(decideWith(page, card.id, texts)).resolves.toBe("ok");
      const [kept, ...rest] = await page.call<Task[]>("tasks");
      expect(rest).toStrictEqual([]);
      // Everything else as the agent proposed it.
      expect(kept).toMatchObject({
        ...texts,
        agentId: agent.id,
        dueAt: momentOf(TASK.due),
      });
      const [reply] = await page.call<AgentReplyView[]>("agentReplies", {
        conversationId: dm,
      });
      expect(reply?.proposal).toMatchObject({
        ...texts,
        edited: true,
        status: "done",
      });
      expect(reply?.proposal).not.toHaveProperty("editable");

      const entries = await boss.call<ActivityEntry[]>("activity", {
        kind: "agent.proposal",
        personId: member.id,
      });
      expect(entries[0]?.detail).toStrictEqual({
        agent: agent.name,
        edited: "yes",
        tool: "create_task",
      });
      const { rows } = await sql.query("SELECT * FROM activity");
      const outside = JSON.stringify([entries, rows, boss.events()]);
      expect(outside).not.toMatch(/orchard|pears|supplier/u);

      await s.say(page, dm, "thanks");
      const told = s.asked.at(-1)?.instructions ?? "";
      expect(told).toContain(
        "The to-do proposed here, in other words of theirs: they approved it and it went to their board."
      );
      expect(JSON.stringify(s.asked.at(-1))).not.toMatch(/orchard|pears/u);
    }, 90_000);

    it("takes only words the card can have shown, once, from whoever asked, and keeps waiting otherwise", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const page = await s.page(member);
      const { dm } = await desk(boss, page);
      const card = proposed(await s.say(page, dm, "note a to-do"));
      const cant = L("core.toolApprovals.cantUseText");
      const mine = { title: "Call the orchard" };
      const wrong = [
        { title: "Pay\u202E me" },
        { title: " Call the orchard" },
        { title: "" },
        { title: "t".repeat(MAX_TASK_TITLE + 1) },
        { due: "2027-02-01" },
        { byAgent: "" },
        { owner: owner.id },
      ];
      for (const texts of wrong) {
        await expect(decideWith(page, card.id, texts)).resolves.toBe(cant);
      }
      await expect(decideWith(page, card.id, { title: 7 })).resolves.not.toBe(
        "ok"
      );
      // A refusal takes no words with it, and leaves the choice open.
      await expect(decideWith(page, card.id, mine, "refused")).resolves.toBe(
        cant
      );
      await expect(decideWith(boss, card.id, mine)).resolves.toBe(
        L("core.toolApprovals.notFound")
      );
      await expect(status(card.id)).resolves.toBe("pending");
      await expect(page.call("tasks")).resolves.toStrictEqual([]);

      // One to-do, in the words of whichever came first.
      const again = await s.page(member);
      const other = { title: "Call the market" };
      const answers = await Promise.all([
        decideWith(page, card.id, mine),
        decideWith(again, card.id, other),
        decide(page, card.id),
      ]);
      const decided = L("core.toolApprovals.decided");
      expect(answers.toSorted()).toStrictEqual(
        ["ok", decided, decided].toSorted()
      );
      const won = [mine, other, { title: TASK.title }][answers.indexOf("ok")];
      await expect(page.call("tasks")).resolves.toMatchObject([won]);
      const { rows } = await sql.query<{ title: string }>(
        "SELECT args->>'title' AS title FROM tool_approvals WHERE id = $1",
        [card.id]
      );
      expect(rows).toStrictEqual([won]);
    }, 90_000);

    it("runs none of their words once it expired, or once they lost the agent", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const page = await s.page(member);
      const { dm } = await desk(boss, page);
      const mine = { title: "Call the orchard" };
      const late = proposed(await s.say(page, dm, "note a to-do"));
      await sql.query(
        "UPDATE tool_approvals SET created_at = 1, expires_at = 2 WHERE id = $1",
        [late.id]
      );
      await decideWith(page, late.id, mine);
      await expect(status(late.id)).resolves.toBe("expired");
      const { rows } = await sql.query(
        "SELECT args->>'title' AS title, args->'edited' AS edited FROM tool_approvals WHERE id = $1",
        [late.id]
      );
      expect(rows).toStrictEqual([{ edited: null, title: TASK.title }]);

      const lost = proposed(await s.say(page, dm, "note a to-do too"));
      await permit(["post", "talk_to_agents"]);
      await decideWith(page, lost.id, mine);
      await expect(status(lost.id)).resolves.toBe("revoked");
      await expect(page.call("tasks")).resolves.toStrictEqual([]);
    }, 90_000);

    it("follows the board's own limit, and goes on top of what is there", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const page = await s.page(member);
      const { dm } = await desk(boss, page);
      await sql.query(
        "INSERT INTO tasks (id, owner, title, position, created_at) SELECT 'full-' || n, $1, 'Busy', n, 1 FROM generate_series(1, $2::int) n",
        [member.id, TASK_LIMITS.perPerson]
      );
      const card = proposed(await s.say(page, dm, "note a to-do"));
      await expect(decide(page, card.id)).resolves.toBe("ok");
      await expect(status(card.id)).resolves.toBe("failed");
      await expect(page.call("tasks")).resolves.toHaveLength(
        TASK_LIMITS.perPerson
      );
      const told = await boss.call<ActivityEntry[]>("activity", {
        kind: "agent.proposal",
        personId: member.id,
      });
      const before = told.length;

      await page.call("removeTask", { id: "full-1" });
      const next = proposed(await s.say(page, dm, "note a to-do now"));
      expect(s.asked.at(-1)?.instructions).toContain("their board is full");
      await decide(page, next.id);
      const [top] = await page.call<Task[]>("tasks");
      expect(top).toMatchObject({ title: TASK.title });
      const after = await boss.call<ActivityEntry[]>("activity", {
        kind: "agent.proposal",
        personId: member.id,
      });
      expect(after).toHaveLength(before + 1);
    }, 90_000);

    it("needs no right to create channels, and ends when they lose the agent before approving", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const page = await s.page(member);
      const { dm } = await desk(boss, page);
      await permit(["post", "dm_agents", "talk_to_agents"]);
      const first = proposed(await s.say(page, dm, "note a to-do"));
      expect(s.asked[0]?.tools?.map((t) => t.name)).toStrictEqual([
        "create_task",
        "create_routine",
        "remember",
        "ask_question",
        "make_file",
      ]);
      await decide(page, first.id);
      await expect(page.call("tasks")).resolves.toHaveLength(1);

      const second = proposed(await s.say(page, dm, "note a to-do too"));
      await permit(["post", "talk_to_agents"]);
      await decide(page, second.id);
      await expect(status(second.id)).resolves.toBe("revoked");
      await expect(page.call("tasks")).resolves.toHaveLength(1);
    }, 90_000);

    it("says nothing of it where others read, and forgets its words with the person", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const page = await s.page(leaver);
      const { agent } = await desk(boss, page);
      const { general } = FIXTURE;
      const card = proposed(
        await s.say(page, general, `@${agent.handle} note a to-do`)
      );
      await expect(said(general)).resolves.toBe(
        L("shared.toolApprovals.taskProposedInChannel")
      );
      const theirs = await boss.call<AgentReplyView[]>("agentReplies", {
        conversationId: general,
      });
      expect(theirs.filter((r) => r.proposal !== undefined)).toStrictEqual([]);
      expect(JSON.stringify(boss.events())).not.toContain("supplier");
      await decide(page, card.id);
      await expect(page.call("tasks")).resolves.toHaveLength(1);

      const staff = new PostgresAdministration(s.pool);
      await staff.removePerson(owner.id, leaver.id);
      await staff.purgePerson(owner.id, leaver.id);
      const { rows } = await sql.query<{ n: number }>(
        "SELECT (SELECT count(*) FROM tool_approvals WHERE requested_by = $1)::int + (SELECT count(*) FROM tasks WHERE owner = $1)::int AS n",
        [leaver.id]
      );
      expect(rows).toStrictEqual([{ n: 0 }]);
    }, 90_000);

    it("keeps in their routines exactly what the card showed, once approved, and runs that", async () => {
      const s = await server(ROUTINE, "create_routine");
      const boss = await s.page(owner);
      const page = await s.page(member);
      const { agent, dm } = await desk(boss, page);
      const card = proposedRoutine(await s.say(page, dm, "make me a routine"));
      expect(card).toMatchObject({
        name: ROUTINE.name,
        prompt: ROUTINE.request,
        schedule: { days: [1, 5], time: "09:00", times: ["09:00", "17:30"] },
        status: "pending",
      });
      await expect(said(dm)).resolves.toBe(
        L("shared.toolApprovals.routineProposed", { name: ROUTINE.name })
      );
      await expect(page.call("listRoutines")).resolves.toStrictEqual([]);

      const again = await s.page(member);
      const answers = await Promise.all(
        [page, again].map(async (p) => await decide(p, card.id))
      );
      expect(answers.toSorted()).toStrictEqual(
        ["ok", L("core.toolApprovals.decided")].toSorted()
      );
      const [kept, ...rest] = await page.call<Routine[]>("listRoutines");
      expect(rest).toStrictEqual([]);
      expect(kept).toMatchObject({
        agentId: agent.id,
        conversationId: dm,
        enabled: true,
        name: card.name,
        prompt: card.prompt,
        schedule: card.schedule,
        scope: "me",
      });
      expect(kept?.nextAt).toBeGreaterThan(Date.now());
      await waitFor(
        "the news of the routines",
        () => heard(page, "routines_changed") === 1
      );
      // Asked last, so that news on its way would be here by now.
      await expect(boss.call("listRoutines")).resolves.toStrictEqual([]);
      expect(heard(boss, "routines_changed")).toBe(0);

      // The team's history: that she made one of hers, and nothing of it.
      const entries = await boss.call<ActivityEntry[]>("activity", {
        personId: member.id,
      });
      expect(entries[0]).toMatchObject({
        detail: { scope: "me" },
        kind: "routine.created",
      });
      const { rows } = await sql.query(
        "SELECT * FROM activity WHERE detail::text LIKE '%create_routine%' OR detail::text LIKE '%Prices%'"
      );
      expect(rows).toStrictEqual([]);

      // The agent hears what became of it. A run reads the request alone, and proposes nothing.
      await s.say(page, dm, "thanks");
      expect(s.asked.at(-1)?.instructions).toContain(
        `Routine "${ROUTINE.name}": they approved it and it went to their routines.`
      );
      await page.call("runRoutine", { id: kept?.id });
      await s.idle();
      expect(s.asked.at(-1)?.input).toHaveLength(1);
      expect(JSON.stringify(s.asked.at(-1)?.input)).toContain(ROUTINE.request);
      expect(s.asked.at(-1)?.tools ?? []).toStrictEqual([]);
    }, 90_000);

    it("proposes no routine in a channel, even when the service sends one back", async () => {
      const s = await server(ROUTINE, "create_routine");
      const boss = await s.page(owner);
      const page = await s.page(member);
      const { agent } = await desk(boss, page);
      const { general } = FIXTURE;
      await expect(
        s.say(page, general, `@${agent.handle} make me a routine`)
      ).resolves.toBeUndefined();
      await expect(said(general)).resolves.toBe(
        L("shared.toolApprovals.routineElsewhere")
      );
      expect(s.asked.at(-1)?.tools?.map((t) => t.name)).toStrictEqual([
        "create_channel",
        "create_task",
        "remember",
        "make_file",
      ]);
      const { rows } = await sql.query(
        "SELECT 1 FROM tool_approvals WHERE tool = 'create_routine' AND conversation_id = $1",
        [general]
      );
      expect(rows).toStrictEqual([]);
    }, 90_000);

    it("says that no routine was made, and why, in place of an answer that calls it done", async () => {
      const done = "Done, every day at nine.";
      const late = {
        ...ROUTINE,
        date: "2026-01-15",
        times: ["09:00"],
        weekdays: null,
      };
      const told: unknown[] = [];
      for (const [args, beside] of [
        [late, []],
        [late, [inWords(done)]],
        [{ ...ROUTINE, times: ["9h"] }, [inWords(done)]],
        // Told once that an answer takes one, it answers in words.
        [ROUTINE, [SECOND]],
      ] as const) {
        const s = await server(args, "create_routine", {
          after: [inWords(done)],
          beside: [...beside],
        });
        const boss = await s.page(owner);
        const page = await s.page(member);
        const { dm } = await desk(boss, page);
        await expect(
          s.say(page, dm, "make me a routine")
        ).resolves.toBeUndefined();
        told.push(await said(dm));
        for (const one of running.splice(0)) {
          await stop(one);
        }
      }
      const past: unknown = expect.stringMatching(
        /^Nenhuma rotina foi criada: esse horário já passou\./u
      );
      expect(told).toStrictEqual([
        past,
        past,
        L("shared.toolApprovals.routineUnclear", { max: MAX_TIMES }),
        L("shared.toolApprovals.routineTogether"),
      ]);
    }, 90_000);

    it("says that nothing was created, and why, in place of words that call it done", async () => {
      const done = inWords("Done, it is on your list.");
      const channel = { name: "supplier", topic: null };
      const beyond = { ...proposing(channel, "create_channel"), call_id: "" };
      const memory = { text: "Prefers PDF" };
      const report = {
        ...proposing(
          { format: "pdf", message: "Here it is.", name: "Report" },
          "make_file"
        ),
        call_id: "call_2",
        id: "fc_2",
      };
      const cases: [
        tool: Parameters<typeof server>[1],
        args: unknown,
        more: Parameters<typeof server>[2],
      ][] = [
        // It stopped at its limit, with the call whole or in the middle of it.
        ["create_task", TASK, { beside: [done], ended: "incomplete" }],
        ["create_channel", channel, { beside: [done], ended: "incomplete" }],
        ["create_routine", ROUTINE, { beside: [done], ended: "incomplete" }],
        // A day that isn't one.
        ["create_task", { ...TASK, due: "2026-02-30" }, { beside: [done] }],
        // Another call with no id: no result could go back to either.
        ["create_task", TASK, { beside: [done, beyond] }],
        // Told once that an answer takes one, it answers in words.
        ["create_task", TASK, { after: [done], beside: [SECOND] }],
        // The words that go with a memory are the answer: they stay.
        ["remember", { text: "" }, { beside: [inWords("At nine.")] }],
        // Not when they go with a file too, that it asks for next to it twice.
        [
          "remember",
          memory,
          {
            after: [done, proposing(memory, "remember"), report],
            beside: [done, report],
          },
        ],
      ];
      const told: unknown[] = [];
      for (const [tool, args, more] of cases) {
        const s = await server(args, tool, more);
        const boss = await s.page(owner);
        const page = await s.page(member);
        const { dm } = await desk(boss, page);
        await expect(s.say(page, dm, "note a to-do")).resolves.toBeUndefined();
        told.push(await said(dm));
        const [reply] = await page.call<AgentReplyView[]>("agentReplies", {
          conversationId: dm,
        });
        expect(reply).toMatchObject({ status: "done" });
        // Nothing of it is left to continue: they ask again.
        expect(reply).not.toHaveProperty("truncated");
        for (const one of running.splice(0)) {
          await stop(one);
        }
      }
      expect(told).toStrictEqual([
        notMade("noTask", "notMadeCut"),
        notMade("noChannel", "notMadeCut"),
        notMade("noRoutine", "notMadeCut"),
        notMade("noTask", "notMadeUnclear"),
        notMade("noChannel", "noTask", "notMadeTogether"),
        notMade("noRoutine", "noTask", "notMadeTogether"),
        `At nine.\n\n${notMade("noMemory")}`,
        notMade("noFile", "notMadeTogether"),
      ]);
    }, 120_000);

    it("ends, to be tried again, when a memory came with a lookup that no result could go back to", async () => {
      const search = {
        ...proposing({ query: "PDF" }, "wiki_search"),
        call_id: "",
      };
      const s = await server({ text: "Prefers PDF" }, "remember", {
        beside: [inWords("Let me look that up."), search],
      });
      const boss = await s.page(owner);
      const page = await s.page(member);
      const { dm } = await desk(boss, page);
      await s.say(page, dm, "note a to-do");
      const [reply] = await page.call<AgentReplyView[]>("agentReplies", {
        conversationId: dm,
      });
      expect(reply).toMatchObject({ reason: "incomplete", status: "failed" });
      await expect(said(dm)).resolves.not.toContain("Let me");
    }, 90_000);

    it("says that no channel was created to whoever may not create one", async () => {
      const s = await server(
        { name: "supplier", topic: null },
        "create_channel",
        {
          beside: [inWords("Done, I created #supplier.")],
        }
      );
      const boss = await s.page(owner);
      const page = await s.page(member);
      const { dm } = await desk(boss, page);
      await permit(["post", "dm_agents", "talk_to_agents"]);
      await expect(s.say(page, dm, "note a to-do")).resolves.toBeUndefined();
      await expect(said(dm)).resolves.toBe(notMade("noChannel", "notMadeHere"));
    }, 90_000);

    it("lets no words out with a tool that doesn't exist", async () => {
      const s = await server({}, "create_task", {
        after: [
          inWords("Done, I sent the email."),
          proposing({ to: "Caio" }, "send_email"),
        ],
      });
      const boss = await s.page(owner);
      const page = await s.page(member);
      const { dm } = await desk(boss, page);
      await s.say(page, dm, "write to Caio");
      await expect(said(dm)).resolves.toBe(
        notMade("nothingDone", "notMadeHere")
      );
    }, 90_000);

    it("asks without the words that came along, once a proposal was turned back", async () => {
      const ask = {
        choices: [],
        question: "Which time zone do you mean?",
      };
      const s = await server(ROUTINE, "create_routine", {
        after: [
          inWords("Done, every day at nine."),
          proposing(ask, "ask_question"),
        ],
        beside: [{ ...proposing(TASK), call_id: "call_2", id: "fc_2" }],
      });
      const boss = await s.page(owner);
      const page = await s.page(member);
      const { dm } = await desk(boss, page);
      // Asked before anything was turned back, its words go with it.
      await s.say(page, dm, "hello");
      await expect(said(dm)).resolves.toBe(
        `Done, every day at nine.\n\n${ask.question}`
      );
      await s.say(page, dm, "make me a routine");
      await expect(said(dm)).resolves.toBe(ask.question);
    }, 90_000);

    it("proposes the one it sends alone once it heard that two are none", async () => {
      const s = await server(ROUTINE, "create_routine", {
        after: [proposing(ROUTINE, "create_routine")],
        beside: [SECOND],
      });
      const boss = await s.page(owner);
      const page = await s.page(member);
      const { dm } = await desk(boss, page);
      const card = proposedRoutine(await s.say(page, dm, "make me a routine"));
      expect(card).toMatchObject({ name: ROUTINE.name, status: "pending" });
      expect(s.asked).toHaveLength(2);
      await expect(said(dm)).resolves.toBe(
        L("shared.toolApprovals.routineProposed", { name: ROUTINE.name })
      );
    }, 90_000);

    it("follows the editor's limit and its times when they approve, and none refused is kept", async () => {
      const day = new Date(Date.now() + 86_400_000).toLocaleDateString("sv-SE");
      const s = await server(
        { ...ROUTINE, date: day, times: ["09:00"], weekdays: null },
        "create_routine"
      );
      const boss = await s.page(owner);
      const page = await s.page(member);
      const { agent, dm } = await desk(boss, page);

      const refused = proposedRoutine(await s.say(page, dm, "a routine"));
      await decide(page, refused.id, "refused");
      // Its day went by while the card waited.
      const late = proposedRoutine(await s.say(page, dm, "a routine again"));
      await sql.query(
        `UPDATE tool_approvals SET args = jsonb_set(args, '{schedule,date}', '"2020-01-15"') WHERE id = $1`,
        [late.id]
      );
      await expect(decide(page, late.id)).resolves.toBe("ok");
      await expect(status(late.id)).resolves.toBe("failed");
      await expect(page.call("listRoutines")).resolves.toStrictEqual([]);

      for (let n = 1; n <= MAX_AGENT_ROUTINES; n += 1) {
        await page.call("saveRoutine", {
          routine: {
            agentId: agent.id,
            conversationId: dm,
            enabled: true,
            name: `Busy ${n}`,
            prompt: "Look",
            schedule: { days: [1], time: "09:00" },
          },
        });
      }
      const full = proposedRoutine(await s.say(page, dm, "one more a routine"));
      await expect(decide(page, full.id)).resolves.toBe("ok");
      await expect(status(full.id)).resolves.toBe("failed");
      await expect(page.call("listRoutines")).resolves.toHaveLength(
        MAX_AGENT_ROUTINES
      );
      await s.say(page, dm, "and now?");
      expect(s.asked.at(-1)?.instructions).toContain(
        "all the routines you may run"
      );
    }, 90_000);
  }
);
