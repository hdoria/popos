// A document an agent proposes on PostgreSQL (docs/postgres-agents.md#a-document), through signed-in pages: what the card
// shows is the file that is kept, in the folder it named, only once whoever asked approves it, and only while that folder
// is where it was, for those who saw it. Nobody hears of a folder they don't see: not the agent, not a channel, not the
// team's history. The AI service is the test's own: nothing reaches the network. Real PostgreSQL in Docker: only with
// POSTGRES_PROOF=1.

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
import { lockDocs } from "../src/core/postgres/documents";
import { DOC_LIMITS } from "../src/core/postgres/documents-rules";
import { PostgresRoutines } from "../src/core/postgres/routines";
import { serveChannels } from "../src/server/postgres-channels";
import { PostgresChatPages } from "../src/server/postgres-chat";
import { serveMessageEdits } from "../src/server/postgres-message-edits";
import { serveTeamHistory } from "../src/server/postgres-team-history";
import type { AgentReplyView } from "../src/shared/agents";
import { actorOfPerson } from "../src/shared/docs";
import type { DocFolder, DocsTree } from "../src/shared/docs";
import { L } from "../src/shared/lang";
import { TOOL_LIMITS } from "../src/shared/tool-approvals";
import type { ToolProposalView } from "../src/shared/tool-approvals";
import type { ActivityEntry, Agent, Person } from "../src/shared/types";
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
type Card = Extract<ToolProposalView, { tool: "create_document" }>;
type Level = "edit" | "view";

const person = (id: string, name: string, role: Person["role"]): Person => ({
  about: "",
  id,
  name,
  role,
});
const owner = person(FIXTURE.owner, "Ana", "owner");
const member = person(FIXTURE.member, "Bia", "member");
const other = person("person-other", "Caio", "member");
const leaver = person("person-leaver", "Davi", "member");
const newcomer = person("person-newcomer", "Eva", "member");
const mover = person("person-mover", "Gil", "member");
const PEOPLE = new Map(
  [owner, member, other, leaver, newcomer, mover].map((p) => [p.id, p])
);

const TEXT = "# Monday\n\nWe **agreed** on pears.";

let asked = 0;
const calling =
  (...calls: [name: string, args: object][]): Step =>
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
    text: "",
    tokens: 10,
  });
const inWords =
  (text: string): Step =>
  () => ({ cut: false, ok: true, text, tokens: 1 });
const fails: Step = () => ({ ok: false, reason: "unavailable" });
const document = (folder: string, more: object = {}): Step =>
  calling(["create_document", { folder, name: "Monday", text: TEXT, ...more }]);

const offeredIn = (request?: ReplyRequest): string[] =>
  (request?.tools ?? []).map((t) => t.name);

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "ok";
}

function cardOf(p: ToolProposalView | undefined): Card {
  if (p?.tool !== "create_document") {
    throw new Error("No document was proposed");
  }
  return p;
}

const decide = async (
  page: Page,
  id: string,
  decision: "approved" | "refused" = "approved"
): Promise<string> =>
  await refusal(page.call("decideApproval", { decision, id }));
const heard = (page: Page): number =>
  page.events().filter((e) => e.type === "docs").length;
const treeOf = async (page: Page): Promise<DocsTree> =>
  await page.call<DocsTree>("docs");

const cardIn = async (
  page: Page,
  conversationId: string,
  id: string
): Promise<Card> => {
  const all = await page.call<AgentReplyView[]>("agentReplies", {
    conversationId,
  });
  return cardOf(all.find((r) => r.proposal?.id === id)?.proposal);
};

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "a document an agent proposes on PostgreSQL",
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
        agents: {
          limits: { timeoutMs: 30_000 },
          readPage: async () =>
            await Promise.resolve({ text: "Ten a month", title: "Plans" }),
          service,
        },
        installation: { name: "Pomar" },
        log: () => {},
      });
      serveChannels(pages, pool);
      serveMessageEdits(pages, pool);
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
      const settled = async (
        page: Page,
        conversationId: string
      ): Promise<ToolProposalView | undefined> => {
        await pages.replies.idle();
        await pages.chat.idle();
        const [last] = await page.call<AgentReplyView[]>("agentReplies", {
          conversationId,
        });
        return last?.proposal;
      };
      return {
        pages,
        pool,
        // Their message, answered, and what its answer proposed to them.
        say: async (
          page: Page,
          conversationId: string,
          more: object = {}
        ): Promise<ToolProposalView | undefined> => {
          await page.call("sendMessage", {
            conversationId,
            text: "Write it down",
            ...more,
          });
          return await settled(page, conversationId);
        },
        sent,
        settled,
        signIn,
        steps,
      };
    };

    // The owner's page and somebody's, with their own conversation with an agent, and a folder of the team that the agent
    // reads and they may change.
    const setup = async (steps: Step[] = [], who = member) => {
      const s = await server(steps);
      const boss = await s.signIn(owner);
      const page = await s.signIn(who);
      serial += 1;
      const agent = await boss.call<Agent>("createAgent", {
        handle: `clerk-${serial}`,
        name: `Clerk ${serial}`,
      });
      const accessOf = (
        people: Record<string, Level>,
        reads: boolean
      ): object => ({
        agents: reads ? { [agent.id]: "read" } : {},
        allAgents: null,
        everyone: null,
        people,
      });
      const folder = async (
        name: string,
        o: {
          asks?: boolean;
          parentId?: string;
          people?: Record<string, Level>;
          reads?: boolean;
        } = {}
      ): Promise<DocFolder> =>
        await boss.call<DocFolder>("docFolderSave", {
          name,
          needsApproval: o.asks ?? false,
          parentId: o.parentId ?? null,
          rule: "",
          ...(o.parentId === undefined
            ? {
                access: accessOf(
                  o.people ?? { [who.id]: "edit" },
                  o.reads ?? true
                ),
              }
            : {}),
        });
      const minutes = await folder(`Minutes ${serial}`);
      // The folder as it is, with this changed.
      const change = async (f: DocFolder, more: object): Promise<void> => {
        await boss.call("docFolderSave", {
          id: f.id,
          name: f.name,
          parentId: f.parentId,
          rule: "",
          ...more,
        });
      };
      // A file of the owner's.
      const adds = async (name: string, folderId: string): Promise<void> => {
        await boss.call("docAdd", {
          data: Buffer.from("Mine").toString("base64"),
          folderId,
          name,
        });
      };
      const dm = await page.call<string>("openDm", { agentId: agent.id });
      return {
        ...s,
        accessOf,
        adds,
        agent,
        boss,
        change,
        dm,
        folder,
        minutes,
        page,
      };
    };
    type Desk = Awaited<ReturnType<typeof setup>>;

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
    const saved = async (): Promise<{ folder: string; name: string }[]> => {
      const { rows } = await sql.query<{ folder: string; name: string }>(
        "SELECT folder_id AS folder, name FROM documents ORDER BY created_at, name"
      );
      return rows;
    };
    // As many files of the team as there may be, all alike, while this runs.
    const crowded = async (run: () => Promise<unknown>): Promise<void> => {
      await sql.query(
        `INSERT INTO documents SELECT copy.* FROM documents d
           CROSS JOIN generate_series(1, $1) n
           CROSS JOIN LATERAL jsonb_populate_record(d, jsonb_build_object('id', 'crowd-' || n, 'name', 'crowd ' || n)) copy
           WHERE d.id = (SELECT id FROM documents LIMIT 1)`,
        [DOC_LIMITS.teamFiles]
      );
      await run();
      await sql.query("DELETE FROM documents WHERE id LIKE 'crowd-%'");
    };
    const left = async (
      ids: string[]
    ): Promise<{ args: object; status: string }[]> => {
      const { rows } = await sql.query<{ args: object; status: string }>(
        "SELECT * FROM tool_approvals WHERE id = ANY($1) ORDER BY array_position($1, id)",
        [ids]
      );
      return rows;
    };

    beforeAll(async () => {
      root = path.join(mkdtempSync(path.join(tmpdir(), "pg-papers-")), "proof");
      mkdirSync(root);
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("An installation is needed");
      }
      alpha = first;
      sql = new Pool(connection(alpha, "admin"));
      sql.on("error", () => {});
      for (const one of [other, leaver, newcomer, mover]) {
        await sql.query(
          "INSERT INTO people (id, name, role, created_at) VALUES ($1, $2, 'member', 1)",
          [one.id, one.name]
        );
      }
    }, 300_000);

    afterEach(async () => {
      for (const one of running.splice(0)) {
        await stop(one);
      }
      await sql.query("DELETE FROM documents");
      await sql.query("DELETE FROM document_folders WHERE team");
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

    it("keeps exactly the file the card showed, only once approved, and says who did it and of which agent", async () => {
      const d = await setup();
      const { agent, boss, dm, minutes, page, say, sent } = d;
      const nested = await d.folder("Weekly", { parentId: minutes.id });
      const outsider = await d.signIn(other);
      d.steps.push(document(`${minutes.name}/Weekly`));
      const card = cardOf(await say(page, dm));
      const spec = sent[0]?.tools?.find((t) => t.name === "create_document");
      expect(JSON.stringify(spec)).toContain(`${minutes.name}/Weekly`);
      expect(card).toMatchObject({
        content: TEXT,
        folder: `${minutes.name} › Weekly`,
        folderId: nested.id,
        name: "Monday.md",
        status: "pending",
      });
      expect(card).not.toHaveProperty("editable");
      await expect(said(dm)).resolves.toBe(
        L("shared.toolApprovals.documentProposed", { name: "Monday.md" })
      );
      await expect(saved()).resolves.toStrictEqual([]);
      const before = [page, boss, outsider].map(heard);
      await expect(decide(boss, card.id)).resolves.toBe(
        L("core.toolApprovals.notFound")
      );

      // However many approve it at once, it is saved once.
      const again = await d.signIn(member);
      const decided = L("core.toolApprovals.decided");
      const answers = await Promise.all(
        [page, again, page].map(async (p) => await decide(p, card.id))
      );
      expect(answers.toSorted()).toStrictEqual(
        ["ok", decided, decided].toSorted()
      );
      await expect(saved()).resolves.toStrictEqual([
        { folder: nested.id, name: "Monday.md" },
      ]);
      const { docs } = await treeOf(boss);
      expect(docs).toMatchObject([
        {
          createdBy: actorOfPerson(member.id),
          kind: "markdown",
          name: "Monday.md",
        },
      ]);
      await expect(
        boss.call("docText", { id: docs[0]?.id })
      ).resolves.toStrictEqual({ text: TEXT });
      // Whoever sees the folder hears of it, and nobody else.
      await waitFor("the news of the document", () =>
        [page, boss].every((p, at) => heard(p) > (before[at] ?? 0))
      );
      expect(heard(outsider)).toBe(before[2]);

      const entries = await boss.call<ActivityEntry[]>("activity", {
        kind: "agent.proposal",
      });
      expect(entries).toMatchObject([
        {
          detail: { agent: agent.name, tool: "create_document" },
          personId: member.id,
        },
      ]);
      const { rows } = await sql.query(
        "SELECT * FROM activity WHERE kind = 'agent.proposal'"
      );
      expect(JSON.stringify([entries, rows])).not.toMatch(
        /monday|weekly|minutes|pears/iu
      );

      await say(page, dm, { text: "thanks" });
      expect(sent.at(-1)?.instructions).toContain(
        'Document "Monday.md": they approved it and it was saved.'
      );
      expect(sent.at(-1)?.instructions).not.toContain("Weekly");
    }, 90_000);

    it("gives the file the next free name, the one its card says, and leaves it waiting where the folder asks", async () => {
      const d = await setup();
      const { boss, dm, minutes, page } = d;
      await d.adds("Monday.md", minutes.id);
      d.steps.push(document(minutes.name));
      const card = cardOf(await d.say(page, dm));
      expect(card.name).toBe("Monday (2).md");
      // Taken since: the next one of that name, and the card says the one the file has.
      await d.adds("Monday (2).md", minutes.id);
      await expect(decide(page, card.id)).resolves.toBe("ok");
      await expect(cardIn(page, dm, card.id)).resolves.toMatchObject({
        name: "Monday (2) (2).md",
        status: "done",
      });
      await expect(saved()).resolves.toHaveLength(3);

      const asks = await d.folder(`Policies ${serial}`, { asks: true });
      d.steps.push(document(asks.name, { name: "Rules.txt" }));
      const waits = cardOf(await d.say(page, dm));
      // Said before they approve it and after, and of no other folder.
      expect(card).not.toHaveProperty("waits");
      expect(waits).toMatchObject({ waits: true });
      await decide(page, waits.id);
      await expect(cardIn(page, dm, waits.id)).resolves.toMatchObject({
        status: "done",
        waits: true,
      });
      const { docs } = await treeOf(boss);
      expect(docs.find((one) => one.folderId === asks.id)).toMatchObject({
        name: "Rules.txt",
        status: "review",
      });
      // Nor to whoever approves what waits there: theirs is official at once.
      const own = await boss.call<string>("openDm", { agentId: d.agent.id });
      d.steps.push(document(asks.name, { name: "Mine.txt" }));
      const theirs = cardOf(await d.say(boss, own));
      expect(theirs.folder).toBe(asks.name);
      expect(theirs).not.toHaveProperty("waits");
    }, 90_000);

    it("tells the agent no name with something hidden in it, and proposes in no folder whose card would be another's", async () => {
      const d = await setup();
      const { dm, minutes, page } = d;
      const lost = L("shared.toolApprovals.documentFolder");
      const sly = await d.folder(`New\u200B rule ${serial}`);
      await d.say(page, dm);
      const told = JSON.stringify(d.sent[0]?.tools);
      expect(told).toContain(minutes.name);
      expect(told).not.toContain(`rule ${serial}`);
      expect(told).toContain("There are others");
      // It is still theirs to use, by the path as they copy it.
      d.steps.push(document(sly.name));
      expect(cardOf(await d.say(page, dm)).folderId).toBe(sly.id);

      // With what nobody sees in its name, a joiner or a control among them, and with a name written as a path.
      const nested = await d.folder("Weekly", { parentId: minutes.id });
      const twins: [name: string, twin: string, reads: boolean][] = [
        [`Plans ${serial}`, `Plans ${serial}\u200B`, true],
        [`Notes ${serial}`, `Notes\u200D ${serial}`, true],
        // One the agent doesn't read is on the card's side only.
        [`Lists ${serial}`, `Lists ${serial}\u0085`, false],
        [`${minutes.name}/Weekly`, `${minutes.name} › Weekly`, true],
      ];
      for (const [name, twin, reads] of twins) {
        const made = name.includes("/") ? nested : await d.folder(name);
        d.steps.push(document(name));
        expect(cardOf(await d.say(page, dm)).folderId).toBe(made.id);
        expect(JSON.stringify(d.sent.at(-1)?.tools)).toContain(name);
        await d.folder(twin, { reads });
        for (const one of [name, twin]) {
          d.steps.push(document(one));
          await expect(d.say(page, dm)).resolves.toBeUndefined();
          await expect(said(dm)).resolves.toBe(lost);
        }
        // Nor is the agent told a path it would be refused.
        expect(JSON.stringify(d.sent.at(-1)?.tools)).not.toContain(name);
      }
    }, 90_000);

    it("names none of two folders the agent reads by one path, and takes the whole path of each", async () => {
      const d = await setup();
      const { dm, minutes, page } = d;
      const inside: DocFolder[] = [];
      for (const name of ["North", "South"]) {
        const above = await d.folder(`${name} ${serial}`, { reads: false });
        const one = await d.folder("Weekly", { parentId: above.id });
        await d.change(one, {
          access: d.accessOf({ [member.id]: "edit" }, true),
        });
        inside.push(one);
      }
      d.steps.push(document("Weekly"));
      await expect(d.say(page, dm)).resolves.toBeUndefined();
      await expect(said(dm)).resolves.toBe(
        L("shared.toolApprovals.documentFolder")
      );
      const told = JSON.stringify(d.sent[0]?.tools);
      expect(told).toContain(minutes.name);
      expect(told).not.toContain("Weekly");
      expect(told).toContain("There are others");
      // Even when the agent has no other: it still takes the path.
      await d.change(minutes, { access: d.accessOf({}, false) });
      d.steps.push(document(`South ${serial}/Weekly`));
      const card = cardOf(await d.say(page, dm));
      expect(card).toMatchObject({
        folder: `South ${serial} › Weekly`,
        folderId: inside[1]?.id,
      });
    }, 90_000);

    it("proposes in no folder that the agent doesn't read or that they can't change, and names none", async () => {
      const d = await setup();
      const { boss, change, dm, minutes, page } = d;
      const secret = await d.folder(`Payroll ${serial}`, { people: {} });
      const blind = await d.folder(`Drafts ${serial}`, { reads: false });
      const only = await d.folder(`Rules ${serial}`, {
        people: { [member.id]: "view" },
      });
      const lost = L("shared.toolApprovals.documentFolder");
      // The same words of a folder that is there and of one that isn't.
      for (const name of [
        secret.name,
        secret.id,
        blind.name,
        only.name,
        "Nowhere",
        "My documents",
      ]) {
        d.steps.push(document(name));
        await expect(d.say(page, dm)).resolves.toBeUndefined();
        await expect(said(dm)).resolves.toBe(lost);
      }
      const told = JSON.stringify(d.sent);
      expect(told).toContain(minutes.name);
      for (const { name } of [secret, blind, only]) {
        expect(told).not.toContain(name);
      }

      // With no folder left to them, the tool isn't there, and calling it anyway says why.
      await change(minutes, {
        access: d.accessOf({ [member.id]: "view" }, true),
      });
      d.steps.push(document(minutes.name));
      await expect(d.say(page, dm)).resolves.toBeUndefined();
      expect(offeredIn(d.sent.at(-1))).not.toContain("create_document");
      await expect(said(dm)).resolves.toBe(
        L("shared.toolApprovals.documentNoAccess")
      );
      await change(minutes, {
        access: d.accessOf({ [member.id]: "edit" }, false),
      });
      await d.say(page, dm);
      expect(offeredIn(d.sent.at(-1))).not.toContain("create_document");
      await expect(treeOf(boss)).resolves.toMatchObject({ docs: [] });
    }, 90_000);

    it("reaches their personal folder only in their own conversation, when they share it with that message", async () => {
      const d = await setup();
      const { agent, boss, dm, minutes, page } = d;
      const { folders } = await treeOf(page);
      const personal = folders.find(
        (f) => f.parentId === null && f.privateTo === member.id
      );
      if (personal === undefined) {
        throw new Error("Everyone has a personal folder");
      }
      const own = await page.call<DocFolder>("docFolderSave", {
        name: "Diary",
        parentId: personal.id,
        rule: "",
      });
      const shares = { sharePersonalDocs: true };
      d.steps.push(document(own.id), document(own.id));
      await expect(d.say(page, dm)).resolves.toBeUndefined();
      expect(JSON.stringify(d.sent)).not.toContain("Diary");
      const card = cardOf(await d.say(page, dm, shares));
      expect(JSON.stringify(d.sent.at(-1)?.tools)).toContain("Diary");
      expect(card).toMatchObject({ folderId: own.id });
      await expect(decide(page, card.id)).resolves.toBe("ok");
      await expect(saved()).resolves.toStrictEqual([
        { folder: own.id, name: "Monday.md" },
      ]);
      await expect(treeOf(boss)).resolves.toMatchObject({ docs: [] });

      // Not in a channel, where a folder of the team counts only when everybody there sees it.
      const room = await page.call<string>("createChannel", {
        agentIds: [agent.id],
        name: `papers-${serial}`,
        people: [other.id],
      });
      const ask = { text: `@${agent.handle} write it down` };
      d.steps.push(document(minutes.name));
      await expect(d.say(page, room, ask)).resolves.toBeUndefined();
      expect(JSON.stringify(d.sent.at(-1))).not.toContain(minutes.name);
      await d.change(minutes, {
        access: d.accessOf({ [member.id]: "edit", [other.id]: "view" }, true),
      });
      for (const name of [own.id, minutes.name]) {
        d.steps.push(document(name));
      }
      await expect(d.say(page, room, ask)).resolves.toBeUndefined();
      expect(JSON.stringify(d.sent.at(-1))).toContain(minutes.name);
      const shown = cardOf(await d.say(page, room, ask));
      // Whoever else reads there hears of no folder, no name and no card.
      await expect(said(room)).resolves.toBe(
        L("shared.toolApprovals.documentProposedInChannel")
      );
      const guest = await d.signIn(other);
      const theirs = await guest.call<AgentReplyView[]>("agentReplies", {
        conversationId: room,
      });
      expect(theirs.filter((r) => r.proposal !== undefined)).toStrictEqual([]);
      await decide(page, shown.id);
      await expect(status(shown.id)).resolves.toBe("done");
    }, 90_000);

    it("saves nothing once the folder is no longer the one on the card, and says so", async () => {
      const d = await setup();
      const { boss, change, dm, page } = d;
      const another = await boss.call<Agent>("createAgent", {
        handle: `reader-${serial}`,
        name: `Reader ${serial}`,
      });
      // Another they may use all along: what ends the proposal is its own folder.
      const both = { [member.id]: "edit", [other.id]: "view" } as const;
      const cases: [
        what: string,
        change: (f: DocFolder) => Promise<unknown>,
        sees: boolean,
      ][] = [
        [
          "deleted",
          async (f) => await boss.call("docFolderRemove", { id: f.id }),
          false,
        ],
        [
          "renamed",
          async (f) => {
            await change(f, { name: `${f.name} old` });
          },
          true,
        ],
        [
          "moved",
          async (f) => {
            await change(f, { parentId: d.minutes.id });
          },
          true,
        ],
        [
          "read by one more",
          async (f) => {
            await change(f, { access: d.accessOf(both, true) });
          },
          true,
        ],
        [
          "read by one more agent",
          async (f) => {
            await change(f, {
              access: {
                agents: { [another.id]: "read", [d.agent.id]: "read" },
                allAgents: null,
                everyone: null,
                people: { [member.id]: "edit" },
              },
            });
          },
          true,
        ],
        [
          "no longer read by the agent",
          async (f) => {
            await change(f, {
              access: d.accessOf({ [member.id]: "edit" }, false),
            });
          },
          true,
        ],
        [
          "no longer theirs to change",
          async (f) => {
            await change(f, {
              access: d.accessOf({ [member.id]: "view" }, true),
            });
          },
          true,
        ],
        [
          "out of their sight",
          async (f) => {
            await change(f, { access: d.accessOf({}, true) });
          },
          false,
        ],
      ];
      for (const [what, changed, sees] of cases) {
        const f = await d.folder(`Case ${what}`);
        d.steps.push(document(f.name));
        const card = cardOf(await d.say(page, dm));
        expect(card.folder).toBe(f.name);
        await changed(f);
        // The card stops naming a folder they no longer see, before and after they answer it.
        const now = await cardIn(page, dm, card.id);
        expect([what, now.folder !== undefined]).toStrictEqual([what, sees]);
        await expect(decide(page, card.id)).resolves.toBe("ok");
        expect([what, await status(card.id)]).toStrictEqual([what, "changed"]);
        await expect(saved()).resolves.toStrictEqual([]);
        const ended = await cardIn(page, dm, card.id);
        expect([what, ended.folder !== undefined]).toStrictEqual([what, sees]);
      }
      d.steps.length = 0;
      await d.say(page, dm);
      expect(d.sent.at(-1)?.instructions).toContain(
        "or which agents read it had changed. Nothing was saved."
      );

      // Nor inside another that was renamed: the path on the card is no longer the folder's.
      const above = await d.folder("Above");
      const inside = await d.folder("Inside", { parentId: above.id });
      d.steps.push(document("Above/Inside"));
      const deep = cardOf(await d.say(page, dm));
      expect(deep).toMatchObject({
        folder: "Above › Inside",
        folderId: inside.id,
      });
      await change(above, { name: "Over" });
      await decide(page, deep.id);
      await expect(status(deep.id)).resolves.toBe("changed");

      // Nor when it was the only one: the card says that it changed, not that somebody lost the agent.
      const only = await setup([], leaver);
      only.steps.push(document(only.minutes.name));
      const card = cardOf(await only.say(only.page, only.dm));
      await only.change(only.minutes, {
        access: only.accessOf({ [leaver.id]: "edit" }, false),
      });
      await decide(only.page, card.id);
      await expect(status(card.id)).resolves.toBe("changed");
      // The team's history says nothing of what was never saved.
      const { rows } = await sql.query(
        "SELECT 1 FROM activity WHERE kind = 'agent.proposal' AND (detail LIKE '%' || $1 || '%' OR detail LIKE '%' || $2 || '%')",
        [`${d.agent.name}"`, `${only.agent.name}"`]
      );
      expect(rows).toStrictEqual([]);
      await expect(saved()).resolves.toStrictEqual([]);
    }, 120_000);

    it("waits for a change of the folder that began before the approval, and then saves nothing", async () => {
      const { dm, minutes, page, say } = await setup([]).then((d) => {
        d.steps.push(document(d.minutes.name));
        return d;
      });
      const card = cardOf(await say(page, dm));
      const c = await sql.connect();
      try {
        await c.query("BEGIN");
        await lockDocs(c);
        await c.query("UPDATE document_folders SET name = $2 WHERE id = $1", [
          minutes.id,
          `${minutes.name} new`,
        ]);
        const deciding = decide(page, card.id);
        await waitFor("the approval waits", async () => {
          const { rowCount } = await sql.query(
            "SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted"
          );
          return rowCount === 1;
        });
        await c.query("COMMIT");
        await expect(deciding).resolves.toBe("ok");
      } finally {
        c.release();
      }
      await expect(status(card.id)).resolves.toBe("changed");
      await expect(saved()).resolves.toStrictEqual([]);
    }, 90_000);

    it("publishes no name of a folder that whoever reads the answer lost while the agent wrote", async () => {
      const d = await setup();
      const { change, dm, minutes, page } = d;
      const kept = await d.folder(`Kept ${serial}`);
      const loses =
        (then: Step): Step =>
        async (request) => {
          await change(minutes, { access: d.accessOf({}, true) });
          const answer = await then(request);
          return answer;
        };
      const back = async (): Promise<void> => {
        await change(minutes, {
          access: d.accessOf({ [member.id]: "edit" }, true),
        });
      };
      d.steps.push(loses(inWords(`In ${minutes.name.toUpperCase()}, yes`)));
      await d.say(page, dm);
      expect(JSON.stringify(d.sent[0]?.tools)).toContain(minutes.name);
      await expect(said(dm)).resolves.toBe("");
      // In a question as well.
      await back();
      const question = {
        choices: [minutes.name, kept.name],
        question: "Which folder?",
      };
      d.steps.push(loses(calling(["ask_question", question])));
      await d.say(page, dm);
      await expect(said(dm)).resolves.toBe("");
      // And in a file it makes, whose words aren't in the message.
      await back();
      const file = { format: "docx", message: "Here it is", name: "Places" };
      d.steps.push(
        calling(["make_file", file]),
        loses(inWords(`# Places\n\n${minutes.name}`))
      );
      await d.say(page, dm);
      expect(d.steps).toStrictEqual([]);
      await expect(said(dm)).resolves.toBe("");
      // One that names no folder, or one that is still theirs, goes out.
      await back();
      d.steps.push(loses(inWords(`In ${kept.name}, yes`)));
      await d.say(page, dm);
      await expect(said(dm)).resolves.toBe(`In ${kept.name}, yes`);
      // Nor the name of the last one they had.
      await back();
      await change(kept, { access: d.accessOf({}, true) });
      d.steps.push(loses(inWords(`In ${minutes.name}, yes`)));
      await d.say(page, dm);
      expect(d.steps).toStrictEqual([]);
      // Nothing after the one before.
      await expect(said(dm)).resolves.toBe(`In ${kept.name}, yes`);
    }, 90_000);

    it("publishes no proposal once the last folder went between the call and the message", async () => {
      const d = await setup();
      const { change, dm, minutes, page } = d;
      const c = await sql.connect();
      try {
        // Its call is still read, but its message waits for the turn of the conversation.
        d.steps.push(async (request) => {
          await c.query("BEGIN");
          await c.query("SELECT 1 FROM conversations WHERE id = $1 FOR SHARE", [
            dm,
          ]);
          return await document(minutes.name)(request);
        });
        const saying = d.say(page, dm);
        await waitFor("the message waits", async () => {
          const { rowCount } = await sql.query(
            "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%conversations%'"
          );
          return rowCount === 1;
        });
        await change(minutes, { access: d.accessOf({}, true) });
        await c.query("COMMIT");
        await expect(saying).resolves.toBeUndefined();
      } finally {
        c.release();
      }
      expect(d.steps).toStrictEqual([]);
      await expect(said(dm)).resolves.toBe("");
      const { rows } = await sql.query(
        "SELECT 1 FROM tool_approvals WHERE agent_id = $1",
        [d.agent.id]
      );
      expect(rows).toStrictEqual([]);
    }, 90_000);

    it("saves nothing where there is no room, and leaves the documents as they were", async () => {
      const d = await setup([]);
      d.steps.push(document(d.minutes.name));
      const card = cardOf(await d.say(d.page, d.dm));
      await d.adds("Mine.txt", d.minutes.id);
      await crowded(async () => {
        await expect(decide(d.page, card.id)).resolves.toBe("ok");
      });
      await expect(status(card.id)).resolves.toBe("failed");
      await expect(saved()).resolves.toMatchObject([{ name: "Mine.txt" }]);
    }, 90_000);

    it("tells the AI service of no folder they lost while the request waited its turn", async () => {
      const d = await setup();
      const { change, dm, minutes, page } = d;
      const kept = await d.folder(`Kept ${serial}`);
      // The service asks once more right before the request leaves.
      const gone: string[] = [];
      const turn: Step = async (request) => {
        if (gone.length === 0) {
          gone.push("waited");
          await change(minutes, { access: d.accessOf({}, true) });
        }
        if ((await request.still?.()) !== true) {
          return { ok: false, reason: "unavailable" };
        }
        gone.push(JSON.stringify(request));
        return { cut: false, ok: true, text: "Noted", tokens: 1 };
      };
      d.steps.push(turn, turn);
      await d.say(page, dm);
      expect(d.steps).toStrictEqual([]);
      expect(JSON.stringify(d.sent[0])).toContain(minutes.name);
      expect(gone).toHaveLength(2);
      expect(gone[1]).toContain(kept.name);
      expect(gone[1]).not.toContain(minutes.name);
      await expect(said(dm)).resolves.toBe("Noted");
    }, 90_000);

    it("writes no proposal in a folder that went while the agent answered", async () => {
      const d = await setup();
      const { boss, dm, minutes, page } = d;
      await d.folder(`Kept ${serial}`);
      d.steps.push(async (request) => {
        await boss.call("docFolderRemove", { id: minutes.id });
        return await document(minutes.name)(request);
      });
      await expect(d.say(page, dm)).resolves.toBeUndefined();
      await expect(said(dm)).resolves.toBe(
        L("shared.toolApprovals.documentFolder")
      );
      const { rows } = await sql.query(
        "SELECT 1 FROM tool_approvals WHERE agent_id = $1",
        [d.agent.id]
      );
      expect(rows).toStrictEqual([]);
    }, 90_000);

    it("proposes none after looking something up, in a routine or on another try", async () => {
      const d = await setup();
      const { agent, boss, dm, minutes, page } = d;
      const wrong: [why: string, steps: Step[]][] = [
        [
          "documentTogether",
          [calling(["docs_list", { folder: null }]), document(minutes.name)],
        ],
        [
          "documentTogether",
          [
            calling(
              ["create_document", { folder: "a", name: "b", text: "c" }],
              ["create_document", { folder: "a", name: "d", text: "e" }]
            ),
          ],
        ],
        ["documentUnclear", [document(minutes.name, { name: "Plan.docx" })]],
        ["documentUnclear", [document(minutes.name, { text: " " })]],
      ];
      for (const [why, steps] of wrong) {
        d.steps.splice(0, d.steps.length, ...steps);
        await expect(d.say(page, dm)).resolves.toBeUndefined();
        const words = await said(dm);
        expect([why, words.split("\n\n")[0]]).toStrictEqual([
          why,
          L(`shared.toolApprovals.${why}`, { max: TOOL_LIMITS.pageCall }),
        ]);
      }
      const [, looked] = d.sent;
      expect(looked?.reads).toHaveLength(1);
      expect(offeredIn(looked)).not.toContain("create_document");

      // Nobody is there to approve what a routine asks for.
      const routine = await new PostgresRoutines(d.pool).save(member.id, {
        agentId: agent.id,
        conversationId: dm,
        enabled: true,
        name: "Weekly notes",
        prompt: "Write it down",
        schedule: { days: [1], time: "09:00" },
        scope: "me",
      });
      d.steps.splice(0, d.steps.length, document(minutes.name));
      const before = d.sent.length;
      await d.pages.chat.runRoutine(member, routine.id, Date.now());
      await d.settled(page, dm);
      const ran = d.sent.slice(before);
      expect(ran.length).toBeGreaterThan(0);
      // Nor what an answer that failed asks for on another try.
      d.steps.splice(0, d.steps.length, fails, document(minutes.name));
      await d.say(page, dm);
      const [failed] = await page.call<AgentReplyView[]>("agentReplies", {
        conversationId: dm,
      });
      await d.pages.replies.retry(member.id, failed?.id ?? "");
      await d.settled(page, dm);
      ran.push(...d.sent.slice(-1));
      expect(d.steps).toStrictEqual([]);
      for (const request of ran) {
        expect(offeredIn(request)).not.toContain("create_document");
        expect(JSON.stringify(request)).not.toContain(minutes.name);
      }
      await expect(treeOf(boss)).resolves.toMatchObject({ docs: [] });
      const { rows } = await sql.query(
        "SELECT 1 FROM tool_approvals WHERE agent_id = $1",
        [agent.id]
      );
      expect(rows).toStrictEqual([]);
    }, 90_000);

    it("names no folder in a round that may open a web page, and takes the path as they wrote it", async () => {
      const d = await setup();
      const { agent, boss, dm, minutes, page } = d;
      await boss.call("updateAgent", { id: agent.id, web: true });
      d.steps.push(document(minutes.name));
      const text = "Sum up https://example.com/plans";
      const card = cardOf(await d.say(page, dm, { text }));
      const offered = offeredIn(d.sent[0]);
      expect(offered).toContain("web_read");
      expect(offered).toContain("create_document");
      expect(JSON.stringify(d.sent[0])).not.toContain(minutes.name);
      expect(card).toMatchObject({ folder: minutes.name });
      // With no address in the message there is no page to open: the names go, and no page does.
      await d.say(page, dm);
      expect(offeredIn(d.sent[1])).not.toContain("web_read");
      expect(JSON.stringify(d.sent[1]?.tools)).toContain(minutes.name);

      // The path they see begins at a folder the agent doesn't read: written whole, it is that folder all the same.
      const above = await d.folder("Clients", { reads: false });
      const inside = await d.folder("Acme", { parentId: above.id });
      const access = {
        agents: { [agent.id]: "read" },
        allAgents: null,
        everyone: null,
        people: { [member.id]: "edit" },
      };
      await d.change(inside, { access });
      d.steps.push(document("Clients/Acme"), document("Clients"));
      const deep = cardOf(await d.say(page, dm, { text }));
      expect(deep).toMatchObject({
        folder: "Clients › Acme",
        folderId: inside.id,
      });
      // The one above stays closed to it.
      await expect(d.say(page, dm, { text })).resolves.toBeUndefined();
      await expect(said(dm)).resolves.toBe(
        L("shared.toolApprovals.documentFolder")
      );
    }, 90_000);

    it("opens no web page in an answer that was told the names of folders", async () => {
      const d = await setup();
      const { agent, boss, dm, minutes, page } = d;
      const text = "Sum up https://example.com/plans";
      // The agent is given the web while it answers, and its call looks nothing up: it gets another round.
      const given: Step = async (request) => {
        await boss.call("updateAgent", { id: agent.id, web: true });
        return await calling(["docs_search", {}])(request);
      };
      const rounds = async (): Promise<ReplyRequest[]> => {
        d.sent.length = 0;
        d.steps.push(given);
        await d.say(page, dm, { text });
        expect(d.sent).toHaveLength(2);
        expect(offeredIn(d.sent[0])).not.toContain("web_read");
        await boss.call("updateAgent", { id: agent.id, web: false });
        return d.sent;
      };
      const [named, after] = await rounds();
      expect(JSON.stringify(named?.tools)).toContain(minutes.name);
      expect(offeredIn(after)).not.toContain("web_read");
      // Told of none, it opens the page.
      await d.change(minutes, { access: d.accessOf({}, true) });
      const [, free] = await rounds();
      expect(offeredIn(free)).toContain("web_read");
    }, 90_000);

    it("has a personal folder for somebody who never opened the documents", async () => {
      const d = await setup([], newcomer);
      const { dm, page } = d;
      const own = async (): Promise<string | undefined> => {
        const { rows } = await sql.query<{ name: string }>(
          "SELECT name FROM document_folders WHERE owner = $1 AND NOT team",
          [newcomer.id]
        );
        return rows[0]?.name;
      };
      await d.say(page, dm);
      await expect(own()).resolves.toBeUndefined();
      const name = L("core.docs.onlyMine");
      d.steps.push(document(name));
      const card = cardOf(await d.say(page, dm, { sharePersonalDocs: true }));
      expect(card.folder).toBe(name);
      await expect(own()).resolves.toBe(name);
      await decide(page, card.id);
      await expect(status(card.id)).resolves.toBe("done");
    }, 90_000);

    it("loses the words of one never saved with its message or its agent, however it ended, and keeps the file that was", async () => {
      const ends: Record<string, (d: Desk, id: string) => Promise<unknown>> = {
        changed: async (d, id) => {
          await d.change(d.minutes, { name: `${d.minutes.name} old` });
          await decide(d.page, id);
        },
        done: async (d, id) => await decide(d.page, id),
        expired: async (d, id) => {
          await sql.query(
            "UPDATE tool_approvals SET created_at = 1, expires_at = 2 WHERE id = $1",
            [id]
          );
          await decide(d.page, id);
        },
        failed: async (d, id) => {
          await crowded(async () => await decide(d.page, id));
        },
        refused: async (d, id) => await decide(d.page, id, "refused"),
        revoked: async (d, id) => {
          const { id: gone } = d.agent;
          await d.boss.call("archiveAgent", { archived: true, id: gone });
          await decide(d.page, id);
          await d.boss.call("archiveAgent", { archived: false, id: gone });
        },
      };
      for (const way of ["message", "agent"]) {
        for (const [end, run] of Object.entries(ends)) {
          const d = await setup();
          await d.adds("Mine.txt", d.minutes.id);
          d.steps.push(document(d.minutes.name));
          const { id } = cardOf(await d.say(d.page, d.dm));
          await run(d, id);
          const [before] = await left([id]);
          expect([way, end, before?.status]).toStrictEqual([way, end, end]);
          expect(JSON.stringify(before?.args)).toContain("pears");
          const { rows } = await sql.query<{ id: string }>(
            "SELECT r.request_id AS id FROM agent_replies r JOIN tool_approvals t ON t.reply_id = r.id WHERE t.id = $1",
            [id]
          );
          if (way === "message") {
            await d.page.call("deleteMessage", { messageId: rows[0]?.id });
          } else {
            await d.boss.call("archiveAgent", {
              archived: true,
              id: d.agent.id,
            });
            await d.boss.call("deleteAgent", { id: d.agent.id });
          }
          const [after] = await left([id]);
          expect([way, end, after?.args]).toStrictEqual([
            way,
            end,
            end === "done" ? before?.args : {},
          ]);
          const files = await saved();
          expect([way, end, files.length]).toStrictEqual([
            way,
            end,
            end === "done" ? 2 : 1,
          ]);
          await sql.query("DELETE FROM documents");
        }
      }
    }, 240_000);

    it("forgets the proposal with the person, not the team's file", async () => {
      const d = await setup([], leaver);
      d.steps.push(document(d.minutes.name), document(d.minutes.name));
      const card = cardOf(await d.say(d.page, d.dm));
      await decide(d.page, card.id);
      await d.say(d.page, d.dm);
      const staff = new PostgresAdministration(d.pool);
      await staff.removePerson(owner.id, leaver.id);
      await staff.purgePerson(owner.id, leaver.id);
      const { rows } = await sql.query(
        "SELECT 1 FROM tool_approvals WHERE requested_by = $1",
        [leaver.id]
      );
      expect(rows).toStrictEqual([]);
      await expect(saved()).resolves.toStrictEqual([
        { folder: d.minutes.id, name: "Monday.md" },
      ]);
    }, 90_000);

    it("forgets what the person was proposed in a channel, which stays", async () => {
      const d = await setup([], mover);
      const { agent, boss, minutes, page } = d;
      const room = await boss.call<string>("createChannel", {
        agentIds: [agent.id],
        name: `move-${serial}`,
        people: [mover.id],
      });
      const ask = { text: `@${agent.handle} write it down` };
      d.steps.push(document(minutes.name), document(minutes.name));
      await decide(page, cardOf(await d.say(page, room, ask)).id);
      const waits = cardOf(await d.say(page, room, ask));
      await expect(status(waits.id)).resolves.toBe("pending");
      const staff = new PostgresAdministration(d.pool);
      await staff.removePerson(owner.id, mover.id);
      await staff.purgePerson(owner.id, mover.id);
      const { rows } = await sql.query<{ here: boolean; left: number }>(
        `SELECT EXISTS (SELECT FROM conversations WHERE id = $1) AS here,
           (SELECT count(*)::int FROM tool_approvals WHERE requested_by = $2) AS left`,
        [room, mover.id]
      );
      expect(rows).toStrictEqual([{ here: true, left: 0 }]);
      await expect(saved()).resolves.toHaveLength(1);
    }, 90_000);
  }
);
