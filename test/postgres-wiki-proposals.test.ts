// A page of the team's wiki an agent proposes on PostgreSQL (docs/postgres-agents.md#a-page-of-the-wiki), through
// signed-in pages: what the card shows is what the wiki keeps, only once whoever asked approves it, and never over a page
// somebody changed since the agent read it. Nobody else reads the card, and the team's history says which agent proposed
// it and who approved it, without its words. The AI service is the test's own: nothing reaches the network. Real
// PostgreSQL in Docker: only with POSTGRES_PROOF=1.

/* oxlint-disable no-await-in-loop -- one installation is shared: its steps go in order */
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type {
  AgentService,
  ReplyOutcome,
  ReplyRequest,
} from "../src/core/ai/service";
import { PostgresAdministration } from "../src/core/postgres/administration";
import { WIKI_LIMITS } from "../src/core/postgres/wiki-rules";
import { serveChannels } from "../src/server/postgres-channels";
import { PostgresChatPages } from "../src/server/postgres-chat";
import { serveMessageEdits } from "../src/server/postgres-message-edits";
import { serveTeamHistory } from "../src/server/postgres-team-history";
import { serveWiki } from "../src/server/postgres-wiki";
import type { AgentReplyView } from "../src/shared/agents";
import { L } from "../src/shared/lang";
import { TOOL_LIMITS } from "../src/shared/tool-approvals";
import type { ToolProposalView } from "../src/shared/tool-approvals";
import type {
  ActivityEntry,
  Agent,
  Person,
  WikiPage,
  WikiVersion,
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

type Step = (request: ReplyRequest) => Promise<ReplyOutcome> | ReplyOutcome;
type Card = Extract<
  ToolProposalView,
  { tool: "create_wiki_page" | "edit_wiki_page" }
>;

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

const TITLE = "Orchard";
const BODY = "# Rules\n\n- We pick on Monday, early.\n- Ask Ana first.\n";
const NEXT = BODY.replace("Monday", "Friday");

let asked = 0;
const claiming =
  (text: string, ...calls: [name: string, args: object][]): Step =>
  () => ({
    calls: calls.map(([name, args]) => ({
      arguments: JSON.stringify(args),
      name,
    })),
    continuation: {
      callIds: calls.map(() => `call_${(asked += 1)}`),
      items: [],
    },
    cut: false,
    ok: true,
    text,
    tokens: 10,
  });
const calling = (...calls: [name: string, args: object][]): Step =>
  claiming("", ...calls);
const inWords =
  (text: string): Step =>
  () => ({ cut: false, ok: true, text, tokens: 1 });
// Stopped at its limit, in the middle of these calls.
const cutAt =
  (text: string, ...dropped: string[]): Step =>
  () => ({ cut: true, dropped, ok: true, text, tokens: 10 });
const open = calling(["wiki_read", { page: TITLE }]);
const create = (title = "Pears", text = "Ripe in **March**."): Step =>
  calling(["create_wiki_page", { text, title }]);
const edit = (more: object = {}): Step =>
  calling([
    "edit_wiki_page",
    { new: "Friday", old: "Monday", page: TITLE, ...more },
  ]);

const offeredIn = (request?: ReplyRequest): string[] =>
  (request?.tools ?? []).map((t) => t.name);
const writesIn = (request?: ReplyRequest): string[] =>
  offeredIn(request).filter((name) => name.endsWith("_wiki_page"));

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "ok";
}

function cardOf(p: ToolProposalView | undefined): Card {
  if (p?.tool !== "create_wiki_page" && p?.tool !== "edit_wiki_page") {
    throw new Error("No page was proposed");
  }
  return p;
}

// The rows of everyEnd once all but the last lost their words: all else of them stays.
const emptied = (rows: object[]): object[] =>
  rows.map((row, at) => (at < rows.length - 1 ? { ...row, args: {} } : row));

const decide = async (
  page: Page,
  id: string,
  decision: "approved" | "refused" = "approved"
): Promise<string> =>
  await refusal(page.call("decideApproval", { decision, id }));
const heard = (page: Page): number =>
  page.events().filter((e) => e.type === "wiki").length;
const pageAt = async (page: Page, title = TITLE): Promise<WikiPage | null> =>
  await page.call<WikiPage | null>("wikiPage", { title });

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "a wiki page an agent proposes on PostgreSQL",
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

    // A server whose AI service takes these steps, a call at a time, and then has nothing more to say.
    const server = async (steps: Step[]) => {
      const pool = await startInstallation(alpha);
      pools.push(pool);
      const sent: ReplyRequest[] = [];
      const service: AgentService = {
        model: "test",
        reply: async (request) => {
          sent.push(request);
          return await (steps.shift() ?? inWords("Noted"))(request);
        },
      };
      const pages = new PostgresChatPages(pool, revocationsOf(alpha), {
        agents: { limits: { timeoutMs: 30_000 }, service },
        installation: { name: "Pomar" },
        log: () => {},
      });
      serveChannels(pages, pool);
      serveMessageEdits(pages, pool);
      serveWiki(pages, pool);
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
      const signIn = async (who: Person): Promise<Page> => {
        const page = await openPage(`http://127.0.0.1:${port}`, {
          "x-person": who.id,
        });
        one.list.push(page);
        return page;
      };
      return {
        pool,
        // Their message, answered, and what its answer proposed to them.
        say: async (
          page: Page,
          conversationId: string,
          text = "Write it down"
        ): Promise<ToolProposalView | undefined> => {
          await page.call("sendMessage", { conversationId, text });
          await pages.replies.idle();
          await pages.chat.idle();
          const [last] = await page.call<AgentReplyView[]>("agentReplies", {
            conversationId,
          });
          return last?.proposal;
        },
        sent,
        signIn,
        steps,
      };
    };

    // The owner's page and somebody's, with their own conversation with an agent that reads the wiki, or doesn't.
    const setup = async (
      steps: Step[],
      { wiki = "read", who = member }: { who?: Person; wiki?: string } = {}
    ) => {
      const s = await server(steps);
      const boss = await s.signIn(owner);
      const page = await s.signIn(who);
      const agent = await boss.call<Agent>("createAgent", {
        handle: `desk-${(serial += 1)}`,
        name: `Desk ${serial}`,
        wiki,
      });
      const dm = await page.call<string>("openDm", { agentId: agent.id });
      return { ...s, agent, boss, dm, page };
    };
    const status = async (id: string): Promise<unknown> => {
      const { rows } = await sql.query<{ status: string }>(
        "SELECT status FROM tool_approvals WHERE id = $1",
        [id]
      );
      return rows[0]?.status;
    };
    const said = async (conversationId: string): Promise<string> => {
      const { rows } = await sql.query<{ text: string }>(
        "SELECT text FROM messages WHERE conversation_id = $1 AND author_kind = 'agent' ORDER BY seq DESC LIMIT 1",
        [conversationId]
      );
      return rows[0]?.text ?? "";
    };

    const left = async (
      ids: string[]
    ): Promise<{ args: object; status: string; tool: string }[]> => {
      const { rows } = await sql.query<{
        args: object;
        status: string;
        tool: string;
      }>(
        "SELECT * FROM tool_approvals WHERE id = ANY($1) ORDER BY array_position($1, id)",
        [ids]
      );
      return rows;
    };
    // A page and a change for each way they end without being saved, and then a page that was: Plums.
    const everyEnd = async (d: Awaited<ReturnType<typeof setup>>) => {
      const { agent, boss, dm, page } = d;
      const reads = async (wiki: "none" | "read"): Promise<void> => {
        await sql.query("UPDATE agents SET wiki = $2 WHERE id = $1", [
          agent.id,
          wiki,
        ]);
      };
      const refused = async (id: string): Promise<void> => {
        await decide(page, id, "refused");
      };
      const expired = async (id: string): Promise<void> => {
        await sql.query(
          "UPDATE tool_approvals SET created_at = 1, expires_at = 2 WHERE id = $1",
          [id]
        );
        await decide(page, id);
      };
      const revoked = async (id: string): Promise<void> => {
        await reads("none");
        await decide(page, id);
        await reads("read");
      };
      const full = "Monday\n".padEnd(WIKI_LIMITS.body - 1, "a");
      const change = [open, edit()];
      const approved = async (id: string): Promise<void> => {
        await decide(page, id);
      };
      const created = "create_wiki_page";
      const edited = "edit_wiki_page";
      const cases: {
        as: [tool: string, status: string];
        calls: Step[];
        end: (id: string) => Promise<void>;
      }[] = [
        { as: [created, "refused"], calls: [create()], end: refused },
        { as: [created, "expired"], calls: [create()], end: expired },
        { as: [created, "revoked"], calls: [create()], end: revoked },
        { as: [edited, "refused"], calls: change, end: refused },
        { as: [edited, "expired"], calls: change, end: expired },
        { as: [edited, "revoked"], calls: change, end: revoked },
        {
          as: [edited, "changed"],
          calls: change,
          end: async (id) => {
            await boss.call("wikiSave", { body: NEXT, title: TITLE });
            await decide(page, id);
          },
        },
        // The page has no room for a longer word.
        {
          as: [edited, "failed"],
          calls: [
            calling(["wiki_read", { page: "Long" }]),
            edit({ new: "Wednesday", page: "Long" }),
          ],
          end: approved,
        },
        // Its title is taken by then.
        {
          as: [created, "failed"],
          calls: [create()],
          end: async (id) => {
            await boss.call("wikiSave", { body: "Mine", title: "Pears" });
            await decide(page, id);
          },
        },
        { as: [created, "done"], calls: [create("Plums")], end: approved },
      ];
      await boss.call("wikiSave", { body: BODY, title: TITLE });
      await boss.call("wikiSave", { body: full, title: "Long" });
      const ids: string[] = [];
      for (const { calls, end } of cases) {
        d.steps.push(...calls);
        const { id } = cardOf(await d.say(page, dm));
        await end(id);
        ids.push(id);
      }
      const rows = await left(ids);
      expect(rows.map((r) => [r.tool, r.status])).toStrictEqual(
        cases.map(({ as }) => as)
      );
      expect(rows.map((r) => Object.keys(r.args).length > 0)).toStrictEqual(
        ids.map(() => true)
      );
      return ids;
    };

    beforeAll(async () => {
      root = path.join(mkdtempSync(path.join(tmpdir(), "pg-pages-")), "proof");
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
      await sql.query("DELETE FROM wiki_pages");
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

    it("keeps in the wiki exactly what the card showed, only once approved, and says who did it and of which agent", async () => {
      const d = await setup([create()]);
      const { agent, boss, dm, page, say, sent } = d;
      const card = cardOf(await say(page, dm));
      expect(card).toMatchObject({
        body: "Ripe in **March**.",
        status: "pending",
        title: "Pears",
      });
      // Its words are changed later, in the wiki.
      expect(card).not.toHaveProperty("editable");
      await expect(said(dm)).resolves.toBe(
        L("shared.toolApprovals.pageProposed", { title: "Pears" })
      );
      await expect(pageAt(page, "Pears")).resolves.toBeNull();
      expect(heard(boss)).toBe(0);
      await expect(decide(boss, card.id)).resolves.toBe(
        L("core.toolApprovals.notFound")
      );

      // However many approve it at once, it is made once.
      const again = await d.signIn(member);
      const decided = L("core.toolApprovals.decided");
      const answers = await Promise.all(
        [page, again, page].map(async (p) => await decide(p, card.id))
      );
      expect(answers.toSorted()).toStrictEqual(
        ["ok", decided, decided].toSorted()
      );
      await expect(pageAt(boss, "Pears")).resolves.toMatchObject({
        body: `${card.tool === "create_wiki_page" ? card.body : ""}\n`,
        title: card.title,
        updatedBy: member.id,
      });
      await expect(
        boss.call<WikiVersion[]>("wikiHistory", { title: "Pears" })
      ).resolves.toMatchObject([{ action: "create", by: member.id }]);
      // Everyone who reads the wiki hears that it changed.
      await waitFor("the news of the wiki", () => heard(boss) === 1);

      const entries = await boss.call<ActivityEntry[]>("activity", {
        kind: "agent.proposal",
      });
      expect(entries).toMatchObject([
        {
          detail: { agent: agent.name, tool: "create_wiki_page" },
          personId: member.id,
        },
      ]);
      const { rows } = await sql.query("SELECT * FROM activity");
      expect(JSON.stringify([entries, rows])).not.toMatch(/pears|march/iu);

      await say(page, dm, "thanks");
      expect(sent.at(-1)?.instructions).toContain(
        'Wiki page "Pears": they approved it and it was saved in the wiki.'
      );
    }, 90_000);

    it("changes only the lines on the card of the page it read, and offers that only once it read one", async () => {
      const d = await setup([open, edit()]);
      const { boss, dm, page, sent } = d;
      await boss.call("wikiSave", { body: BODY, title: TITLE });
      const card = cardOf(await d.say(page, dm));
      expect(sent.map(writesIn)).toStrictEqual([
        ["create_wiki_page"],
        ["create_wiki_page", "edit_wiki_page"],
      ]);
      // After a lookup it proposes a page and nothing else.
      expect(offeredIn(sent[1])).not.toContain("create_task");
      expect(card).toMatchObject({
        after: "- We pick on Friday, early.",
        before: "- We pick on Monday, early.",
        status: "pending",
        title: TITLE,
      });
      expect(JSON.stringify(card)).not.toMatch(/hash/iu);
      await expect(pageAt(page)).resolves.toMatchObject({ body: BODY });

      await expect(decide(page, card.id)).resolves.toBe("ok");
      await expect(status(card.id)).resolves.toBe("done");
      await expect(pageAt(boss)).resolves.toMatchObject({
        body: NEXT,
        updatedBy: member.id,
      });
      await d.say(page, dm, "thanks");
      expect(sent.at(-1)?.instructions).toContain(
        `Change to the wiki page "${TITLE}": they approved it`
      );
    }, 90_000);

    it("leaves a page that changed since as it is, and says so", async () => {
      const d = await setup([]);
      const { boss, dm, page } = d;
      const since: [what: string, change: () => Promise<unknown>][] = [
        [
          "edited",
          async () =>
            await boss.call("wikiSave", {
              body: `${BODY}- Bring a basket.\n`,
              title: TITLE,
            }),
        ],
        [
          "renamed",
          async () =>
            await boss.call("wikiSave", {
              body: BODY,
              rename: TITLE,
              title: "Grove",
            }),
        ],
        [
          "deleted",
          async () => await boss.call("wikiRemove", { title: TITLE }),
        ],
      ];
      for (const [what, change] of since) {
        await sql.query("DELETE FROM wiki_pages");
        await boss.call("wikiSave", { body: BODY, title: TITLE });
        d.steps.push(open, edit());
        const card = cardOf(await d.say(page, dm, what));
        await change();
        const { rows: before } = await sql.query(
          "SELECT * FROM wiki_pages ORDER BY key"
        );
        await expect(decide(page, card.id)).resolves.toBe("ok");
        await expect(status(card.id)).resolves.toBe("changed");
        const { rows: after } = await sql.query(
          "SELECT * FROM wiki_pages ORDER BY key"
        );
        expect(after).toStrictEqual(before);
        await d.say(page, dm, "and?");
        expect(d.sent.at(-1)?.instructions).toContain(
          "the page had changed since you read it. Nothing was saved."
        );
      }
      // The team's history says nothing of what was never saved.
      const { rows } = await sql.query(
        "SELECT 1 FROM activity WHERE kind = 'agent.proposal' AND detail LIKE '%' || $1 || '%'",
        [d.agent.name]
      );
      expect(rows).toStrictEqual([]);

      // Nor over a page that took the title meanwhile.
      d.steps.push(create());
      const card = cardOf(await d.say(page, dm));
      await boss.call("wikiSave", { body: "Mine", title: "pears" });
      await expect(decide(page, card.id)).resolves.toBe("ok");
      await expect(status(card.id)).resolves.toBe("failed");
      await expect(pageAt(page, "Pears")).resolves.toMatchObject({
        body: "Mine\n",
      });
    }, 90_000);

    it("ties the change to the page as it is when it was edited before the answer went out", async () => {
      const d = await setup([]);
      const { boss, dm, page } = d;
      await boss.call("wikiSave", { body: BODY, title: TITLE });
      const other = "- We pick on Monday, late.\n";
      d.steps.push(
        open,
        async (request) => {
          await boss.call("wikiSave", { body: other, title: TITLE });
          return await edit()(request);
        },
        open,
        edit()
      );
      const card = cardOf(await d.say(page, dm));
      expect(d.sent).toHaveLength(4);
      expect(card).toMatchObject({
        after: "- We pick on Friday, late.",
        before: "- We pick on Monday, late.",
      });
      await expect(decide(page, card.id)).resolves.toBe("ok");
      await expect(pageAt(page)).resolves.toMatchObject({
        body: other.replace("Monday", "Friday"),
      });
    }, 90_000);

    it("never sends a change without its place in the page, though the page is again as it read it before the answer goes out", async () => {
      const d = await setup([]);
      const { boss, dm, page } = d;
      await boss.call("wikiSave", { body: BODY, title: TITLE });
      // Every receipt puts the page back: written after the server looks for the passage, and before the answer.
      await sql.query(`CREATE TABLE page_as_read AS SELECT key, body, hash FROM wiki_pages;
        CREATE FUNCTION put_page_back() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN
          UPDATE wiki_pages w SET body = r.body, hash = r.hash FROM page_as_read r WHERE r.key = w.key;
          RETURN NEW;
        END $$;
        CREATE TRIGGER put_page_back AFTER INSERT ON reply_receipts FOR EACH ROW EXECUTE FUNCTION put_page_back()`);
      try {
        d.steps.push(
          open,
          async (request) => {
            await boss.call("wikiSave", { body: "Nothing yet", title: TITLE });
            return await edit()(request);
          },
          open,
          edit()
        );
        const card = cardOf(await d.say(page, dm));
        expect(d.sent).toHaveLength(4);
        expect(card).toMatchObject({
          after: "- We pick on Friday, early.",
          before: "- We pick on Monday, early.",
        });
        await expect(decide(page, card.id)).resolves.toBe("ok");
        await expect(pageAt(page)).resolves.toMatchObject({ body: NEXT });
      } finally {
        await sql.query(
          "DROP TRIGGER put_page_back ON reply_receipts; DROP FUNCTION put_page_back(); DROP TABLE page_as_read"
        );
      }
    }, 90_000);

    it("writes no proposal of an agent that stopped reading the wiki while it answered", async () => {
      const d = await setup([]);
      d.steps.push(async (request) => {
        await sql.query("UPDATE agents SET wiki = 'none' WHERE id = $1", [
          d.agent.id,
        ]);
        return await create()(request);
      });
      await expect(d.say(d.page, d.dm)).resolves.toBeUndefined();
      expect(writesIn(d.sent[0])).toStrictEqual(["create_wiki_page"]);
      await expect(said(d.dm)).resolves.toBe("");
      const { rows } = await sql.query(
        "SELECT 1 FROM tool_approvals WHERE agent_id = $1",
        [d.agent.id]
      );
      expect(rows).toStrictEqual([]);
    }, 90_000);

    it("proposes nothing for an agent that doesn't read the wiki, and saves nothing of one that no longer does", async () => {
      const blind = await setup([create()], { wiki: "none" });
      await expect(blind.say(blind.page, blind.dm)).resolves.toBeUndefined();
      expect(writesIn(blind.sent[0])).toStrictEqual([]);
      await expect(said(blind.dm)).resolves.toBe(
        L("shared.toolApprovals.pageNoAccess")
      );

      const d = await setup([create()]);
      const card = cardOf(await d.say(d.page, d.dm));
      await sql.query("UPDATE agents SET wiki = 'none' WHERE id = $1", [
        d.agent.id,
      ]);
      await decide(d.page, card.id);
      await expect(status(card.id)).resolves.toBe("revoked");
      await expect(pageAt(d.page, "Pears")).resolves.toBeNull();
    }, 90_000);

    it("says that nothing was saved, and why, in place of an answer that calls it done", async () => {
      const done = inWords("Done, it is in the wiki.");
      const cases: [why: string, steps: Step[]][] = [
        ["pageTaken", [create("orchard")]],
        ["pageUnclear", [create("Pears", " ")]],
        [
          "pageTogether",
          [
            calling(
              ["create_wiki_page", { text: "a", title: "b" }],
              ["create_wiki_page", { text: "c", title: "d" }]
            ),
            done,
          ],
        ],
        ["pageUnread", [edit(), done]],
        ["pagePassage", [open, edit({ old: "Sunday" }), done]],
        ["pageUnclear", [open, edit({ new: "Monday" }), done]],
      ];
      const d = await setup([]);
      await d.boss.call("wikiSave", { body: BODY, title: TITLE });
      for (const [why, steps] of cases) {
        d.steps.splice(0, d.steps.length, ...steps);
        await expect(d.say(d.page, d.dm, why)).resolves.toBeUndefined();
        const words = await said(d.dm);
        expect(words.split("\n\n")[0]).toBe(
          L(`shared.toolApprovals.${why}`, { max: TOOL_LIMITS.pageCall })
        );
      }
      // Calling for a routine after that doesn't take the page's note away.
      d.steps.splice(
        0,
        d.steps.length,
        calling(
          ["wiki_read", { page: TITLE }],
          ["create_wiki_page", { text: "a", title: "b" }]
        ),
        claiming("Both are done.", ["create_routine", {}])
      );
      await expect(d.say(d.page, d.dm, "both")).resolves.toBeUndefined();
      await expect(said(d.dm)).resolves.toBe(
        [
          "Both are done.",
          ["noPage", "noRoutine", "notMadeTogether"]
            .map((key) => L(`shared.toolApprovals.${key}`))
            .join(" "),
        ].join("\n\n")
      );
      const { rows } = await sql.query<{ title: string }>(
        "SELECT title FROM wiki_pages"
      );
      expect(rows).toStrictEqual([{ title: TITLE }]);
    }, 90_000);

    it("puts the note under what a channel's lead found when it calls a change done that was never proposed, and nowhere else", async () => {
      const d = await setup([]);
      const { agent, boss } = d;
      await boss.call("wikiSave", { body: BODY, title: TITLE });
      const room = await boss.call<string>("createChannel", {
        agentIds: [agent.id],
        name: "led-by-a-desk",
      });
      await boss.call("setChannelAnswers", {
        agentId: agent.id,
        answers: "lead",
        id: room,
      });
      const done = "I corrected the page.";
      const both = calling(
        ["wiki_read", { page: TITLE }],
        ["create_wiki_page", { text: "a", title: "b" }]
      );
      const cases: Step[][] = [
        [
          open,
          claiming(done, [
            "edit_wiki_page",
            { new: "Friday", old: "Sunday", page: TITLE },
          ]),
        ],
        // The note never makes it speak: neither with no words of its own, nor when it has nothing to add.
        [open, edit({ old: "Sunday" })],
        // Nor cut at the change, which its words may call done.
        [open, cutAt(done, "edit_wiki_page")],
        [both, inWords(done)],
        [both, inWords("NOTHING_TO_ADD")],
        // What it only looked up still goes out.
        [open, inWords("On Monday, early.")],
      ];
      for (const steps of cases) {
        d.steps.splice(0, d.steps.length, ...steps);
        await expect(d.say(boss, room)).resolves.toBeUndefined();
      }
      const { rows } = await sql.query<{ text: string }>(
        "SELECT text FROM messages WHERE conversation_id = $1 AND author_kind = 'agent' ORDER BY seq",
        [room]
      );
      const note = (why: string): string =>
        `${done}\n\n${L(`shared.toolApprovals.${why}`, { max: TOOL_LIMITS.pageCall })}`;
      expect(rows.map(({ text }) => text)).toStrictEqual([
        note("pagePassage"),
        note("pageTogether"),
        "On Monday, early.",
      ]);
      const { rows: ends } = await sql.query(
        "SELECT status, reason FROM agent_replies WHERE agent_id = $1 ORDER BY finished_at",
        [agent.id]
      );
      expect(ends).toStrictEqual([
        { reason: null, status: "done" },
        { reason: "incomplete", status: "failed" },
        { reason: "incomplete", status: "failed" },
        { reason: null, status: "done" },
        { reason: null, status: "done" },
        { reason: null, status: "done" },
      ]);
      await expect(pageAt(boss)).resolves.toMatchObject({ body: BODY });
    }, 90_000);

    it("loses the words of one never saved with the message that asked for it, however it ended", async () => {
      const d = await setup([]);
      const { dm, page } = d;
      const ids = await everyEnd(d);
      const before = await left(ids);
      const { rows: requests } = await sql.query<{ id: string }>(
        "SELECT r.request_id AS id FROM agent_replies r JOIN tool_approvals t ON t.reply_id = r.id WHERE t.id = ANY($1)",
        [ids]
      );
      for (const { id } of requests) {
        await page.call("deleteMessage", { messageId: id });
      }
      await expect(left(ids)).resolves.toStrictEqual(emptied(before));
      // Nobody sees their cards any more, and the agent is told of none of them.
      const shown = await page.call<AgentReplyView[]>("agentReplies", {
        conversationId: dm,
      });
      expect(shown.flatMap((r) => r.proposal?.id ?? [])).toStrictEqual([
        ids.at(-1),
      ]);
      await d.say(page, dm, "and?");
      const told = d.sent.at(-1)?.instructions;
      expect(told).toContain('Wiki page "Plums"');
      expect(told).not.toMatch(/Orchard|Pears|Long|undefined/u);
    }, 90_000);

    it("loses the words of one never saved with the agent, however it ended, and keeps the page that was", async () => {
      const d = await setup([]);
      const { agent, boss } = d;
      const ids = await everyEnd(d);
      const before = await left(ids);
      await boss.call("archiveAgent", { archived: true, id: agent.id });
      await expect(left(ids)).resolves.toStrictEqual(before);
      await boss.call("deleteAgent", { id: agent.id });
      await expect(left(ids)).resolves.toStrictEqual(emptied(before));
      await expect(pageAt(boss, "Plums")).resolves.not.toBeNull();
    }, 90_000);

    it("says nothing of it where others read, and forgets the proposal with the person, not the page", async () => {
      const d = await setup(
        [
          create(),
          create("Plums"),
          calling(["wiki_read", { page: "Pears" }]),
          edit({ new: "April", old: "March", page: "Pears" }),
        ],
        { who: leaver }
      );
      const { agent, boss, page } = d;
      const { general } = FIXTURE;
      const card = cardOf(
        await d.say(page, general, `@${agent.handle} write it down`)
      );
      await expect(said(general)).resolves.toBe(
        L("shared.toolApprovals.pageProposedInChannel")
      );
      const theirs = await boss.call<AgentReplyView[]>("agentReplies", {
        conversationId: general,
      });
      expect(theirs.filter((r) => r.proposal !== undefined)).toStrictEqual([]);
      expect(JSON.stringify(boss.events())).not.toMatch(/pears/iu);
      await decide(page, card.id);
      await d.say(page, d.dm);
      const change = cardOf(
        await d.say(page, general, `@${agent.handle} correct it`)
      );
      expect(change).toMatchObject({ after: "Ripe in **April**." });

      const staff = new PostgresAdministration(d.pool);
      await staff.removePerson(owner.id, leaver.id);
      await staff.purgePerson(owner.id, leaver.id);
      const { rows } = await sql.query(
        "SELECT 1 FROM tool_approvals WHERE requested_by = $1",
        [leaver.id]
      );
      expect(rows).toStrictEqual([]);
      await expect(pageAt(boss, "Pears")).resolves.toMatchObject({
        title: "Pears",
      });
      await expect(pageAt(boss, "Plums")).resolves.toBeNull();
    }, 90_000);
  }
);
