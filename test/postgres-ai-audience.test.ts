// Whom a subscription answers (docs/adr/0012): its person alone until they say
// otherwise, on every path that calls the model, for as long as they are here.
// The providers' programs are a stand-in that counts what reached them, so a
// refusal is one that never got that far. Real PostgreSQL in Docker: only with
// POSTGRES_PROOF=1.

/* oxlint-disable no-await-in-loop -- one installation is shared: its steps go in order */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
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

import type { SignInEnds } from "../src/core/engines/plan-accounts";
import { UNASKED } from "../src/core/engines/plan-round";
import type { PlanAnswer, PlanRound } from "../src/core/engines/plan-round";
import { PostgresAdministration } from "../src/core/postgres/administration";
import { AgentDrafts } from "../src/core/postgres/agent-drafts";
import { PostgresAgents } from "../src/core/postgres/agents";
import type { PlanPrograms } from "../src/core/postgres/ai-accounts";
import { PostgresAiConnections } from "../src/core/postgres/ai-connections";
import { aiKeys } from "../src/core/postgres/ai-keys";
import { ChannelSummaries } from "../src/core/postgres/channel-summaries";
import { DmSummaries } from "../src/core/postgres/dm-summaries";
import { DocumentQuestions } from "../src/core/postgres/document-questions";
import { PostgresDocuments } from "../src/core/postgres/documents";
import { drizzleOn } from "../src/core/postgres/drizzle";
import { loadMigrations, migrate } from "../src/core/postgres/migrations";
import { PostgresPeople } from "../src/core/postgres/people";
import { reconcile } from "../src/core/postgres/restore";
import { PostgresRoutines } from "../src/core/postgres/routines";
import { PostgresTeamHistory } from "../src/core/postgres/team-history";
import { ThreadSummaries } from "../src/core/postgres/thread-summaries";
import { transaction } from "../src/core/postgres/transaction";
import { PostgresWikiCuration } from "../src/core/postgres/wiki-curation";
import { PostgresWikiSources } from "../src/core/postgres/wiki-sources";
import { PostgresChatPages } from "../src/server/postgres-chat";
import type { PostgresMethod } from "../src/server/postgres-chat";
import { servePeople } from "../src/server/postgres-people";
import { AdministrationRefusal } from "../src/shared/administration";
import type {
  AiAccount,
  AiAudience,
  AiSignIn,
} from "../src/shared/ai-accounts";
import { AI_CATALOG, modelsOf } from "../src/shared/ai-providers";
import type { AiChoice } from "../src/shared/ai-providers";
import { L } from "../src/shared/lang";
import {
  cleanProof,
  connection,
  defaultRevocations,
  discardRevocations,
  FIXTURE,
  loadProof,
  prepareProof,
  revocationsOf,
  scratchDatabase,
  startInstallation,
} from "./helpers/postgres-proof";
import type { ProofInstallation } from "./helpers/postgres-proof";

const MIGRATION = 60;
const { general, member, owner } = FIXTURE;
// The administrator whose subscription it is.
const ana = "person-ana";
const ACCOUNT = "Claude Ana";
const PDF = Buffer.from("%PDF-1.4\n%%EOF\n");
const [MODEL] = AI_CATALOG.anthropic.models;
const through = (account: string): AiChoice => ({
  account,
  model: MODEL.id,
  provider: "anthropic",
});

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    if (error instanceof AdministrationRefusal) {
      return error.code;
    }
    return error instanceof Error ? error.message : String(error);
  }
  return "ok";
}

// What says no: never whose the account is, its name or its plan.
const REPLY = "core.agentNotes.accountPrivate";
const PAGE = "core.ai.accountPrivate";
const says = (said: string): string => {
  expect(said).not.toMatch(/Ana|Claude|max/u);
  return said;
};

const replied = (r: { reason?: string; said: string; status?: string }) =>
  r.status === "done"
    ? "answered"
    : `${r.reason}: ${says(r.said) === L(REPLY) ? "said" : r.said}`;
const asked = async (p: Promise<unknown>): Promise<string> => {
  const said = await refusal(p);
  return said === "ok" ? "answered" : says(said);
};
const REFUSED = "account-private: said";
const LIMIT = "core.ai.spendingLimit";
const DRAFTED = "Answers about leave";

// In the place of the providers' programs: every sign-in works at once, and while
// `holding`, an answer waits for `release` or for its end.
class Programs implements PlanPrograms {
  asked: string[] = [];
  // Of those, the calls whose words went to the model.
  sent: string[] = [];
  ended = 0;
  removed: string[] = [];
  holding = false;
  text = "Noted.";

  async answer(
    account: { id: string },
    round: PlanRound,
    signal: AbortSignal
  ): Promise<PlanAnswer> {
    this.asked.push(account.id);
    signal.addEventListener("abort", () => {
      this.ended += 1;
    });
    if (this.holding) {
      // oxlint-disable-next-line promise/avoid-new -- it waits for either event
      await new Promise<void>((resolve) => {
        this.held.push(resolve);
        signal.addEventListener("abort", () => {
          resolve();
        });
      });
    }
    if (signal.aborted || !(await round.still())) {
      return UNASKED;
    }
    this.sent.push(account.id);
    return { calls: [], end: "completed", ok: true, text: this.text };
  }

  private readonly held: (() => void)[] = [];
  release(): void {
    this.holding = false;
    for (const go of this.held.splice(0)) {
      go();
    }
  }

  cancel = vi.fn<() => void>();
  code = vi.fn<PlanPrograms["code"]>(async () => await Promise.resolve({}));

  async remove(account: { id: string }): Promise<void> {
    this.removed.push(account.id);
    await Promise.resolve();
  }

  // Finished at its page, a moment after it was asked for.
  signedIn: Promise<void> = Promise.resolve();
  signIn(_account: unknown, ends: SignInEnds): AiSignIn {
    this.signedIn = (async () => {
      await Promise.resolve();
      await ends.keep({ plan: "max" }, async () => {});
      ends.ended?.();
    })();
    return { attempt: "attempt", state: "preparing" };
  }

  finishing = vi.fn<PlanPrograms["finishing"]>();

  signInNow = vi.fn<PlanPrograms["signInNow"]>(() => ({
    attempt: "attempt",
    state: "done",
  }));
}

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "whom a subscription answers on PostgreSQL",
  () => {
    let root = "";
    let alpha: ProofInstallation;
    let sql: Pool;
    let programs: Programs;
    let made = 0;
    const ends: (() => Promise<unknown>)[] = [];

    const server = async () => {
      const pool = await startInstallation(alpha);
      programs = new Programs();
      // What the open pages are told.
      const told: string[] = [];
      const ai = new PostgresAiConnections(pool, {
        changed: () => {
          told.push("ai");
        },
        env: {},
        keys: aiKeys(
          Buffer.from(alpha.secrets.serverKey, "base64"),
          alpha.identity.id
        ),
        programs,
      });
      await ai.load();
      const pages = new PostgresChatPages(pool, revocationsOf(alpha), {
        agents: { service: ai },
        installation: { name: "Pomar" },
        log: () => {},
      });
      // The people's methods as the server wires them.
      const methods = new Map<string, PostgresMethod>();
      const spied = vi
        .spyOn(pages, "register")
        .mockImplementation((method, answer) => {
          methods.set(method, answer);
        });
      servePeople(
        pages,
        pool,
        () => ({ browser: "", code: "", expiresAt: 0, link: "", phone: "" }),
        ai.accounts
      );
      spied.mockRestore();
      const people = async (
        actor: string,
        method: string,
        params: Record<string, unknown>
      ): Promise<void> => {
        await methods.get(method)?.({
          now: Date.now(),
          params,
          person: {
            about: "",
            id: actor,
            name: "",
            role: "admin",
          },
        });
      };
      await pages.start();
      ends.push(async () => {
        await pages.stop();
        await pool.end();
      });
      const { chat, replies } = pages;
      const agents = new PostgresAgents(pool, chat, replies, ai);
      const settle = async (): Promise<void> => {
        await replies.idle();
        await chat.idle();
      };
      const connect = async (
        audience: AiAudience = "owner",
        by = ana,
        name = ACCOUNT
      ): Promise<string> => {
        const { id } = await ai.accounts.connect(by, {
          name,
          provider: "anthropic",
        });
        await programs.signedIn;
        await ai.accounts.setAudience(by, { audience, id });
        return id;
      };
      const agent = async (ai_: AiChoice | null) => {
        made += 1;
        return await agents.create(owner, {
          ai: ai_,
          handle: `aud-${made}`,
          name: `Aud${made}`,
        });
      };
      // The last reply there, once nothing is running.
      const last = async (person: string, conversationId: string) => {
        await settle();
        const all = await replies.replies(person, conversationId);
        const { rows } = await pool.query<{ text: string }>(
          "SELECT text FROM messages WHERE conversation_id = $1 AND author_kind = 'agent' ORDER BY seq DESC LIMIT 1",
          [conversationId]
        );
        return { ...all[0], said: rows[0]?.text ?? "" };
      };
      const ask = async (person: string, agentId: string) => {
        const dm = await agents.openDm(person, agentId);
        await chat.sendMessage(
          { id: person },
          { conversationId: dm.id, text: "Hello?" }
        );
        return { dm: dm.id, ...(await last(person, dm.id)) };
      };
      return {
        agent,
        agents,
        ai,
        ask,
        chat,
        connect,
        last,
        people,
        pool,
        replies,
        settle,
        told,
      };
    };
    type Server = Awaited<ReturnType<typeof server>>;
    const agentIds = async (): Promise<unknown[]> => {
      const { rows } = await sql.query<{ id: string }>(
        "SELECT id FROM agents ORDER BY id"
      );
      return rows;
    };
    // Whom an account answers now, or undefined once it is gone.
    const answersOf = async (s: Server, id: string) => {
      const { accounts } = await s.ai.settings(owner);
      return accounts.find((a) => a.id === id)?.answers;
    };
    beforeAll(async () => {
      process.env.TUCANO_LOCALE = "en";
      root = path.join(mkdtempSync(path.join(tmpdir(), "pg-aud-")), "proof");
      mkdirSync(root);
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("An installation is needed");
      }
      alpha = first;
      sql = new Pool(connection(alpha, "admin"));
      sql.on("error", () => {});
    }, 300_000);

    beforeEach(async () => {
      await sql.query(
        "INSERT INTO people (id, name, role, created_at) VALUES ($1, 'Ana Prado', 'admin', 1) ON CONFLICT (id) DO UPDATE SET role = 'admin', removed_at = NULL, suspended_at = NULL, purged_at = NULL",
        [ana]
      );
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      for (const end of ends.splice(0)) {
        await end();
      }
      await sql.query(
        "DELETE FROM ai_accounts; DELETE FROM ai_default; DELETE FROM activity WHERE kind LIKE 'ai.%'; UPDATE conversations SET agent_ids = '{}' WHERE kind = 'channel'; UPDATE agents SET ai_provider = NULL, ai_model = NULL, ai_account = NULL"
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

    // Every way a person gets the model to work here. Each gives what came of
    // it: "answered", or the words of its refusal. What is not an agent's answer
    // counts for a purpose of its own.
    const PATHS: Record<
      string,
      {
        no: string;
        purpose?: string;
        run: (s: Server, person: string) => Promise<string>;
      }
    > = {
      "a channel's mention": {
        no: REFUSED,
        run: async (s, person) => {
          const { handle, id } = await s.agent(null);
          await sql.query(
            "UPDATE conversations SET agent_ids = ARRAY[$1] WHERE id = $2",
            [id, general]
          );
          await s.chat.sendMessage(
            { id: person },
            { conversationId: general, text: `@${handle} hello` }
          );
          return replied(await s.last(person, general));
        },
      },
      "a channel's summary": {
        no: L(PAGE),
        purpose: "channel-summary",
        run: async (s, person) => {
          await s.chat.sendMessage(
            { id: member },
            { conversationId: general, text: `News ${(made += 1)}` }
          );
          await s.settle();
          const channels = new ChannelSummaries(s.pool, s.ai);
          const { updatedAt } = await channels.read(person, general);
          return await asked(channels.generate(person, general, updatedAt));
        },
      },
      "a DM": {
        no: REFUSED,
        run: async (s, person) => {
          const { id } = await s.agent(null);
          return replied(await s.ask(person, id));
        },
      },
      "a draft of an agent": {
        no: L(PAGE),
        purpose: "agent-draft",
        run: async (s, person) => {
          programs.text = '{"role":"Helper","instructions":"Help."}';
          return await asked(
            new AgentDrafts(s.pool, s.ai).draft(person, { job: DRAFTED })
          );
        },
      },
      "a DM's summary": {
        no: L(PAGE),
        purpose: "dm-summary",
        run: async (s, person) => {
          const { id } = await s.agent(null);
          const dm = await s.agents.openDm(person, id);
          await sql.query(
            "INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at) VALUES ($1, $2, 'person', $3, 'An older word', 1)",
            [`old-${(made += 1)}`, dm.id, person]
          );
          return await asked(
            new DmSummaries(s.pool, s.chat, s.ai).generate(person, dm.id)
          );
        },
      },
      "a new try of what could not be answered": {
        no: REFUSED,
        run: async (s, person) => {
          const { id } = await s.agent(null);
          await sql.query(
            "UPDATE agents SET ai_provider = 'anthropic', ai_model = $1, ai_account = 'gone' WHERE id = $2",
            [MODEL.id, id]
          );
          const failed = await s.ask(person, id);
          expect(failed.reason).toBe("provider-unavailable");
          await sql.query(
            "UPDATE agents SET ai_provider = NULL, ai_model = NULL, ai_account = NULL WHERE id = $1",
            [id]
          );
          await s.replies.retry(person, failed.id ?? "");
          return replied(await s.last(person, failed.dm));
        },
      },
      "a page of the wiki": {
        no: L(PAGE),
        purpose: "wiki",
        run: async (s, person) => {
          const source = await new PostgresWikiSources(s.pool).addNote(person, {
            text: "The pear orchard opens in March.",
            title: `Orchard ${(made += 1)}`,
          });
          programs.text = JSON.stringify({
            body: "The orchard opens in March.",
            title: `Orchard ${made}`,
          });
          const said = await refusal(
            new PostgresWikiCuration(s.pool, s.ai).generate(person, source.id)
          );
          // What it makes of the answer is not at stake here.
          return [L(PAGE), L(LIMIT)].includes(said) ? says(said) : "answered";
        },
      },
      "a question about documents": {
        no: L(PAGE),
        purpose: "document-question",
        run: async (s, person) => {
          const docs = new PostgresDocuments(s.pool);
          const { folders } = await docs.tree(person);
          const mine = folders.find((f) => f.privateTo === person);
          const doc = await docs.add(person, {
            data: Buffer.from("transit midday").toString("base64"),
            folderId: mine?.id ?? "",
            name: `schedule-${(made += 1)}.txt`,
          });
          programs.text = JSON.stringify({ achou: false, resposta: "" });
          return await asked(
            new DocumentQuestions(s.pool, s.ai).ask(person, {
              consent: true,
              docId: doc.id,
              q: "transit",
            })
          );
        },
      },
      "a thread's summary": {
        no: L(PAGE),
        purpose: "thread-summary",
        run: async (s, person) => {
          const said = await s.chat.sendMessage(
            { id: member },
            { conversationId: general, text: `Topic ${(made += 1)}` }
          );
          const threadId = said?.id ?? "";
          await s.chat.sendMessage(
            { id: member },
            { conversationId: general, text: "More of it", threadId }
          );
          await s.settle();
          return await asked(
            new ThreadSummaries(s.pool, s.ai).summarize(person, threadId)
          );
        },
      },
      "a word to a file on its way in": {
        // The file arrives all the same, with nothing suggested.
        no: "arrived alone",
        purpose: "document-catalogue",
        run: async (s, person) => {
          const before = programs.asked.length;
          await new PostgresDocuments(s.pool, { service: s.ai }).arrive(
            person,
            {
              consent: true,
              data: Buffer.from("Rental agreement").toString("base64"),
              name: `lease-${(made += 1)}.txt`,
            }
          );
          return programs.asked.length > before ? "answered" : "arrived alone";
        },
      },
    };

    it.each(Object.entries(PATHS))(
      "answers its person through %s, and nobody else until they say so",
      async (_name, { no, purpose, run }) => {
        const s = await server();
        const id = await s.connect();
        await sql.query("DELETE FROM ai_usage");
        // Not even the installation's owner.
        await expect(run(s, owner)).resolves.toBe(no);
        expect(programs.asked).toStrictEqual([]);
        await expect(run(s, ana)).resolves.toBe("answered");
        expect(programs.asked).toStrictEqual([id]);

        await s.ai.accounts.setAudience(ana, { audience: "everyone", id });
        await expect(run(s, owner)).resolves.toBe("answered");
        expect(programs.asked).toStrictEqual([id, id]);

        // One use for each call that went out, for whoever asked.
        const { rows } = await sql.query(
          "SELECT purpose, person_id FROM ai_usage ORDER BY id"
        );
        expect(rows).toStrictEqual(
          purpose === undefined
            ? []
            : [
                { person_id: ana, purpose },
                { person_id: owner, purpose },
              ]
        );
      },
      60_000
    );

    it("drafts an agent for whoever manages them, and saves none", async () => {
      const s = await server();
      const standing = await s.connect("everyone");
      const picked = await s.connect("everyone", owner, "Claude Pomar");
      const drafts = new AgentDrafts(s.pool, s.ai);
      const before = await agentIds();
      await expect(
        refusal(drafts.draft(member, { job: DRAFTED }))
      ).resolves.not.toBe("ok");
      await expect(refusal(drafts.draft(owner, { job: "HR" }))).resolves.toBe(
        L("core.agentDrafts.short")
      );
      expect(programs.asked).toStrictEqual([]);

      programs.text = "No.";
      await expect(
        refusal(drafts.draft(owner, { job: DRAFTED }))
      ).resolves.toBe(L("core.agentDrafts.failed"));

      // One at a time for each person, through the provider they chose.
      programs.text = '{"role":"Helper","instructions":"Help."}';
      programs.holding = true;
      const first = drafts.draft(owner, { ai: through(picked), job: DRAFTED });
      await expect(
        refusal(drafts.draft(owner, { job: DRAFTED }))
      ).resolves.toBe(L("core.agentDrafts.busy"));
      await vi.waitFor(() => {
        expect(programs.asked).toStrictEqual([standing, picked]);
      });
      programs.release();
      await expect(first).resolves.toStrictEqual({
        access: [],
        instructions: "Help.",
        role: "Helper",
      });
      await expect(agentIds()).resolves.toStrictEqual(before);
    }, 60_000);

    it("sends no description of who stopped managing agents meanwhile", async () => {
      const s = await server();
      await s.connect("everyone", owner, "Claude Pomar");
      programs.holding = true;
      const pending = refusal(
        new AgentDrafts(s.pool, s.ai).draft(ana, { job: DRAFTED })
      );
      await vi.waitFor(() => {
        expect(programs.asked).toHaveLength(1);
      });
      await sql.query("UPDATE people SET role = 'member' WHERE id = $1", [ana]);
      programs.release();
      await expect(pending).resolves.not.toBe("ok");
      expect(programs.sent).toStrictEqual([]);
    }, 60_000);

    // The limit itself: postgres-ai-limit.
    it.each(Object.entries(PATHS))(
      "asks nothing past the month's limit, through %s",
      async (_name, { no, run }) => {
        const s = await server();
        await s.connect("everyone");
        await sql.query("DELETE FROM ai_usage; DELETE FROM ai_months");
        await s.ai.setLimit(owner, 0);
        try {
          await expect(run(s, owner)).resolves.toBe(
            new Map([
              [L(PAGE), L(LIMIT)],
              [
                REFUSED,
                `spending-limit: ${L("core.agentNotes.spendingLimit")}`,
              ],
            ]).get(no) ?? no
          );
        } finally {
          await s.ai.setLimit(owner, null);
        }
        expect(programs.asked).toStrictEqual([]);
        // Not a use of any AI: nothing is counted.
        const { rows } = await sql.query(
          "SELECT purpose FROM ai_usage UNION ALL SELECT month FROM ai_months"
        );
        expect(rows).toStrictEqual([]);
      },
      60_000
    );

    it("never moves to another account, and says no more of it once it is signed out", async () => {
      const s = await server();
      const own = await s.connect();
      const everyones = await s.connect("everyone", owner, "Claude Pomar");
      const { id } = await s.agent(through(own));
      await expect(s.ask(owner, id)).resolves.toMatchObject({
        reason: "account-private",
        said: L(REPLY),
      });
      expect(programs.asked).toStrictEqual([]);
      await sql.query("UPDATE ai_accounts SET status = 'signed-out'");
      await expect(s.ask(owner, id)).resolves.toMatchObject({
        reason: "account-private",
      });
      await expect(s.ask(ana, id)).resolves.toMatchObject({
        reason: "signed-out",
      });
      expect(programs.asked).not.toContain(everyones);
    }, 60_000);

    // A channel's routine is written by one administrator and may be run by
    // another.
    it.each([
      { by: ana, reply: "done", saved: ana },
      { by: owner, reply: "account-private", saved: ana },
      { by: ana, reply: "account-private", saved: owner },
      { by: owner, reply: "account-private", saved: owner },
    ])(
      "answers a routine only when its person wrote it and runs it: $saved, $by",
      async ({ by, reply, saved }) => {
        const s = await server();
        await s.connect();
        const { id: agentId } = await s.agent(null);
        await sql.query(
          "UPDATE conversations SET agent_ids = ARRAY[$1] WHERE id = $2",
          [agentId, general]
        );
        const routines = new PostgresRoutines(s.pool);
        const routine = await routines.save(saved, {
          agentId,
          conversationId: general,
          enabled: true,
          name: "Morning",
          prompt: "Say good morning",
          schedule: { days: [1, 2, 3, 4, 5], time: "09:00" },
          scope: "channel",
        });
        await s.chat.runRoutine({ id: by }, routine.id);
        const run = await s.last(by, general);
        expect(run.status === "done" ? "done" : run.reason).toBe(reply);
        expect(programs.asked).toHaveLength(reply === "done" ? 1 : 0);
      },
      60_000
    );

    it("is widened, signed in to and seen signing in by its person alone, and restricted by any administrator", async () => {
      const s = await server();
      const id = await s.connect();
      const { accounts } = s.ai;
      const widen = async (by: string, audience: unknown = "everyone") =>
        await refusal(accounts.setAudience(by, { audience, id }));
      const notYours = L("core.ai.accountNotYours");
      await expect(widen(owner)).resolves.toBe(notYours);
      await expect(widen(member)).resolves.toBe("not-allowed");
      await expect(widen(ana, "admins")).resolves.toBe("invalid");
      await expect(widen(ana, null)).resolves.toBe("invalid");
      await expect(answersOf(s, id)).resolves.toBe("owner");
      for (const refused of [
        async () => await accounts.signIn(owner, id),
        async () => await accounts.signInNow(owner, { attempt: "attempt", id }),
        async () => {
          await accounts.finish(owner, { attempt: "attempt", code: "x", id });
        },
      ]) {
        await expect(refusal(refused())).resolves.toBe(notYours);
      }
      expect(programs.code).not.toHaveBeenCalled();
      programs.signInNow.mockReturnValueOnce({
        attempt: "attempt",
        state: "waiting",
        url: "https://claude.ai/fixture",
        userCode: "ABCD-1234",
      });
      await expect(
        accounts.signInNow(ana, { attempt: "attempt", id })
      ).resolves.toMatchObject({
        userCode: "ABCD-1234",
      });

      await expect(widen(ana)).resolves.toBe("ok");
      await expect(answersOf(s, id)).resolves.toBe("everyone");
      await expect(widen(member, "owner")).resolves.toBe("not-allowed");
      await expect(widen(owner, "owner")).resolves.toBe("ok");
      await expect(answersOf(s, id)).resolves.toBe("owner");
      // Once more changes nothing and is not told again.
      await expect(widen(owner, "owner")).resolves.toBe("ok");

      const history = await new PostgresTeamHistory(s.pool).activity(owner);
      expect(
        history
          .filter((e) => e.kind === "ai.account_audience")
          .map((e) => [e.personId, e.detail?.name, e.detail?.audience])
          .toReversed()
      ).toStrictEqual([
        [ana, ACCOUNT, "everyone"],
        [owner, ACCOUNT, "owner"],
      ]);

      // Whoever picks a model reads that it is one person's, never whose.
      const settings = await s.ai.settings(owner);
      expect(settings.accounts[0]).toMatchObject({
        mine: false,
        owner: "Ana Prado",
      });
      const options = await s.ai.options(owner);
      expect(options.accounts).toMatchObject([
        { answers: "owner", mine: false },
      ]);
      expect(JSON.stringify(options)).not.toContain("Prado");

      await expect(refusal(accounts.remove(owner, id))).resolves.toBe("ok");
      expect(programs.removed).toStrictEqual([id]);
    }, 60_000);

    // Each ends, at once, what runs for someone it no longer answers.
    const ENDS: Record<
      string,
      {
        by: (s: Server, account: string) => Promise<unknown>;
        // What is left of the account, and of the owner's own question to it.
        left: AiAccount["answers"] | undefined;
        own: "ends" | "goes on";
      }
    > = {
      "an administrator restricts it": {
        by: async (s, id) => {
          await s.ai.accounts.setAudience(owner, { audience: "owner", id });
        },
        left: "owner",
        own: "goes on",
      },
      "its person is no longer an administrator": {
        by: async (s) => {
          await s.people(owner, "setRole", { id: ana, role: "member" });
        },
        left: "owner",
        own: "goes on",
      },
      "its person is removed": {
        by: async (s) => {
          await s.people(owner, "removePerson", { id: ana });
        },
        left: undefined,
        own: "ends",
      },
      "its person is suspended": {
        by: async (s) => {
          await s.people(owner, "suspendPerson", { id: ana });
        },
        left: "nobody",
        own: "ends",
      },
      "its person leaves": {
        by: async (s) => {
          await s.people(ana, "leave", {});
        },
        left: undefined,
        own: "ends",
      },
    };

    it.each(Object.entries(ENDS))(
      "ends what is running when %s",
      async (_name, { by, left, own }) => {
        const s = await server();
        const id = await s.connect("everyone");
        // Another that could answer, and must not in its place.
        await s.connect("everyone", owner, "Claude Pomar");
        const { id: agentId } = await s.agent(through(id));
        programs.holding = true;
        const dms: Record<string, string> = {};
        for (const person of [member, ana]) {
          const dm = await s.agents.openDm(person, agentId);
          dms[person] = dm.id;
          await s.chat.sendMessage(
            { id: person },
            { conversationId: dm.id, text: "Hello?" }
          );
        }
        await vi.waitFor(() => {
          expect(programs.asked).toHaveLength(2);
        });
        await by(s, id);
        const over = own === "ends" ? 2 : 1;
        await vi.waitFor(() => {
          expect(programs.ended).toBe(over);
        });
        programs.release();
        await expect(s.last(member, dms[member] ?? "")).resolves.toMatchObject({
          reason: "account-private",
          said: L(REPLY),
        });
        const [mine] = await sql
          .query<{ status: string }>(
            "SELECT status FROM agent_replies WHERE conversation_id = $1",
            [dms[ana]]
          )
          .then((r) => r.rows);
        expect(mine?.status === "done").toBe(own === "goes on");

        await expect(answersOf(s, id)).resolves.toBe(left);
        await expect(s.ask(member, agentId)).resolves.toMatchObject({
          reason:
            left === undefined ? "provider-unavailable" : "account-private",
        });
        expect(programs.asked).toHaveLength(2);
        await vi.waitFor(() => {
          expect(programs.removed).toStrictEqual(
            left === undefined ? [id] : []
          );
        });
        const { rows } = await sql.query(
          "SELECT person_id FROM activity WHERE kind = 'ai.account_removed'"
        );
        expect(rows).toHaveLength(left === undefined ? 1 : 0);
      },
      60_000
    );

    // Out of the administration and back: what each does, and what is left of
    // the account meanwhile.
    const RETURNS = {
      "demoted and promoted again": {
        away: async (s: Server) => {
          await s.people(owner, "setRole", { id: ana, role: "member" });
        },
        back: async (s: Server) => {
          await s.people(owner, "setRole", { id: ana, role: "admin" });
        },
        meanwhile: "owner",
      },
      "suspended and let back in": {
        away: async (s: Server) => {
          await s.people(owner, "suspendPerson", { id: ana });
        },
        back: async (s: Server) => {
          await s.people(owner, "reactivatePerson", { id: ana });
        },
        meanwhile: "nobody",
      },
    } as const;

    it.each(Object.entries(RETURNS))(
      "answers its person alone once they are %s, until they widen it again",
      async (_name, { away, back, meanwhile }) => {
        const s = await server();
        const id = await s.connect("everyone");
        const hers = await s.connect("owner", ana, "Claude Dela");
        const other = await s.connect("everyone", owner, "Claude Pomar");
        const { id: agentId } = await s.agent(through(id));
        await sql.query(
          "DELETE FROM activity WHERE kind = 'ai.account_audience'"
        );

        await away(s);
        await expect(answersOf(s, id)).resolves.toBe(meanwhile);
        await back(s);
        await expect(answersOf(s, id)).resolves.toBe("owner");
        await expect(answersOf(s, hers)).resolves.toBe("owner");
        await expect(answersOf(s, other)).resolves.toBe("everyone");
        await expect(s.ask(member, agentId)).resolves.toMatchObject({
          reason: "account-private",
        });
        expect(programs.asked).toStrictEqual([]);
        await expect(s.ask(ana, agentId)).resolves.toMatchObject({
          status: "done",
        });

        // One line, of the account that changed, by whoever changed it.
        const { rows } = await sql.query(
          "SELECT person_id, target, detail::jsonb AS detail FROM activity WHERE kind = 'ai.account_audience'"
        );
        expect(rows).toStrictEqual([
          {
            detail: { audience: "owner", name: ACCOUNT, provider: "anthropic" },
            person_id: owner,
            target: id,
          },
        ]);

        await s.ai.accounts.setAudience(ana, { audience: "everyone", id });
        await expect(s.ask(member, agentId)).resolves.toMatchObject({
          status: "done",
        });
      },
      60_000
    );

    // Demoting narrows it too, so only a row left wide shows this check.
    it("answers its person alone while they don't run the installation, even left wide", async () => {
      const s = await server();
      const id = await s.connect("everyone");
      const { id: agentId } = await s.agent(through(id));
      await s.people(owner, "setRole", { id: ana, role: "member" });
      await sql.query("UPDATE ai_accounts SET audience = 'everyone'");

      await expect(answersOf(s, id)).resolves.toBe("owner");
      await expect(s.ask(member, agentId)).resolves.toMatchObject({
        reason: "account-private",
      });
      expect(programs.asked).toStrictEqual([]);
      await expect(s.ask(ana, agentId)).resolves.toMatchObject({
        status: "done",
      });
    }, 60_000);

    it("isn't offered to someone an invite just brought, until it answers everyone", async () => {
      const s = await server();
      const id = await s.connect();
      const { id: agentId } = await s.agent(through(id));
      const people = new PostgresPeople(s.pool);
      const invite = await new PostgresAdministration(s.pool).createInvite(
        owner,
        { role: "member" }
      );
      const came = await people.join(invite.code, "Bia Ficticia");
      if ("error" in came) {
        throw new Error(came.error);
      }
      const offered = async (): Promise<string[] | undefined> => {
        const card = await s.replies.arrival(came.person.id);
        return card?.agentIds.filter((one) => one === agentId);
      };

      await expect(offered()).resolves.toStrictEqual([]);
      await s.ai.accounts.setAudience(ana, { audience: "everyone", id });
      await expect(offered()).resolves.toStrictEqual([agentId]);
    }, 60_000);

    it("tells the open pages when its person's access changes, and that nothing answers once it is gone", async () => {
      const s = await server();
      await s.connect("everyone");
      expect(s.ai.state()).toBe("available");
      const steps: [string, Record<string, unknown>][] = [
        ["setRole", { id: ana, role: "member" }],
        ["setRole", { id: ana, role: "admin" }],
        ["suspendPerson", { id: ana }],
        ["reactivatePerson", { id: ana }],
        ["removePerson", { id: ana }],
      ];
      for (const [method, params] of steps) {
        s.told.length = 0;
        await s.people(owner, method, params);
        await vi.waitFor(() => {
          expect({ method, told: s.told }).toStrictEqual({
            method,
            told: ["ai"],
          });
        });
      }
      expect(s.ai.state()).toBe("unavailable");
    }, 60_000);

    it("stays its person's to see, restrict and remove when they no longer run the installation", async () => {
      const s = await server();
      const id = await s.connect("everyone");
      const other = await s.connect("everyone", owner, "Claude Pomar");
      const { accounts } = s.ai;
      await s.people(owner, "setRole", { id: ana, role: "member" });

      await expect(accounts.mine(ana)).resolves.toMatchObject([
        { answers: "owner", id, mine: true },
      ]);
      await expect(accounts.mine(member)).resolves.toStrictEqual([]);
      // Left wide by some other way than the pages.
      await sql.query("UPDATE ai_accounts SET audience = 'everyone'");
      await expect(
        refusal(accounts.setAudience(ana, { audience: "owner", id }))
      ).resolves.toBe("ok");
      const { rows } = await sql.query(
        "SELECT id, audience FROM ai_accounts ORDER BY audience"
      );
      expect(rows).toStrictEqual([
        { audience: "everyone", id: other },
        { audience: "owner", id },
      ]);

      const attempt = { attempt: "attempt", id };
      // Each is asked only after the one before was refused.
      for (const no of [
        async () => {
          await accounts.setAudience(ana, { audience: "everyone", id });
        },
        async () => await accounts.signIn(ana, id),
        async () => await accounts.signInNow(ana, attempt),
        async () => {
          await accounts.finish(ana, { ...attempt, code: "x" });
        },
        async () =>
          await accounts.connect(ana, {
            name: "Claude Novo",
            provider: "anthropic",
          }),
        // Nobody else's, nor one there never was.
        async () => {
          await accounts.setAudience(ana, { audience: "owner", id: other });
        },
        async () => {
          await accounts.remove(ana, other);
        },
        async () => {
          await accounts.remove(ana, "no-such-account");
        },
        async () => {
          await accounts.remove(member, id);
        },
        async () => await s.ai.settings(ana),
      ]) {
        await expect(refusal(no())).resolves.toBe("not-allowed");
      }
      expect(programs.removed).toStrictEqual([]);

      await expect(refusal(accounts.remove(ana, id))).resolves.toBe("ok");
      expect(programs.removed).toStrictEqual([id]);
      await expect(accounts.mine(ana)).resolves.toStrictEqual([]);
    }, 60_000);

    it("is out of its person's reach too while they are suspended", async () => {
      const s = await server();
      const id = await s.connect();
      const { accounts } = s.ai;
      await s.people(owner, "suspendPerson", { id: ana });
      for (const no of [
        async () => await accounts.mine(ana),
        async () => {
          await accounts.setAudience(ana, { audience: "owner", id });
        },
        async () => {
          await accounts.cancel(ana, { attempt: "attempt", id });
        },
        async () => {
          await accounts.remove(ana, id);
        },
      ]) {
        await expect(refusal(no())).resolves.toBe("not-allowed");
      }
      expect(programs.removed).toStrictEqual([]);
    }, 60_000);

    it("sends nothing while the database can't say whom it answers, and says so as a passing failure", async () => {
      const s = await server();
      const id = await s.connect();
      const { id: agentId } = await s.agent(through(id));
      programs.holding = true;
      const reply = s.ask(ana, agentId);
      await vi.waitFor(() => {
        expect(programs.asked).toHaveLength(1);
      });
      // Only the account's own table fails: everything else still says yes.
      await sql.query("ALTER TABLE ai_accounts RENAME TO ai_accounts_away");
      try {
        programs.release();
        await expect(reply).resolves.toMatchObject({
          reason: "unavailable",
          said: L("core.agentNotes.unavailable"),
        });
      } finally {
        await sql.query("ALTER TABLE ai_accounts_away RENAME TO ai_accounts");
      }
      expect(programs.sent).toStrictEqual([]);
    }, 60_000);

    // A file its model doesn't take is refused before anything is written, but
    // only to whoever it answers: what it takes is not for anyone else.
    it("says what files it takes to its person alone", async () => {
      const s = await server();
      const { id } = await s.ai.accounts.connect(ana, {
        name: "ChatGPT Ana",
        provider: "openai",
      });
      await programs.signedIn;
      const [model] = modelsOf({ account: id, provider: "openai" });
      expect(model.pdfs).toBeFalsy();
      const { id: agentId } = await s.agent({
        account: id,
        model: model.id,
        provider: "openai",
      });
      const send = async (person: string): Promise<string> => {
        const dm = await s.agents.openDm(person, agentId);
        return await refusal(
          s.chat.sendMessage(
            { id: person },
            {
              attachments: [
                {
                  data: PDF,
                  id: randomUUID(),
                  kind: "pdf",
                  mime: "application/pdf",
                  name: "lease.pdf",
                },
              ],
              conversationId: dm.id,
              shareFiles: true,
              text: "What is this?",
            }
          )
        );
      };
      await expect(send(ana)).resolves.toMatch(/Aud\d+/u);
      await expect(send(member)).resolves.toBe("ok");
      expect(programs.asked).toStrictEqual([]);
    }, 60_000);

    it.each(Object.entries(PATHS))(
      "says why when it is its person's alone before %s is answered",
      async (_name, { no, run }) => {
        const s = await server();
        await s.connect("everyone");
        programs.holding = true;
        const said = run(s, owner);
        await vi.waitFor(() => {
          expect(programs.asked).toHaveLength(1);
        });
        await sql.query("UPDATE ai_accounts SET audience = 'owner'");
        programs.release();
        // The file had already arrived: its path counts what was asked.
        await expect(said).resolves.toBe(
          no === "arrived alone" ? "answered" : no
        );
        expect(programs.sent).toStrictEqual([]);
      },
      60_000
    );

    // Nothing here tells the call that waits: it reads the choice again itself.
    it("sends nothing once it is its person's alone, however long it waited", async () => {
      const s = await server();
      const id = await s.connect("everyone");
      const { id: agentId } = await s.agent(through(id));
      programs.holding = true;
      const replies = [s.ask(member, agentId), s.ask(ana, agentId)];
      await vi.waitFor(() => {
        expect(programs.asked).toHaveLength(2);
      });
      await sql.query("UPDATE ai_accounts SET audience = 'owner'");
      programs.release();
      await expect(replies[0]).resolves.toMatchObject({
        reason: "account-private",
      });
      await expect(replies[1]).resolves.toMatchObject({ status: "done" });
      expect(programs.sent).toStrictEqual([id]);
    }, 60_000);

    it("does not start what was asked before it changed", async () => {
      const s = await server();
      const id = await s.connect("everyone");
      const found = await transaction(
        s.pool,
        async (c) => await s.ai.resolve(drizzleOn(c), through(id), [member])
      );
      if (typeof found === "string") {
        throw new TypeError(found);
      }
      await s.ai.accounts.setAudience(owner, { audience: "owner", id });
      await expect(
        found.reply(
          {
            input: [{ role: "user", text: "Hello?" }],
            instructions: "",
            maxOutputTokens: 10,
          },
          AbortSignal.timeout(5000)
        )
      ).resolves.toMatchObject({ ok: false, reason: "account-private" });
      expect(programs.asked).toStrictEqual([]);
    }, 60_000);

    it("answers its person alone in a restored copy", async () => {
      const s = await server();
      const id = await s.connect("everyone");
      await reconcile(sql, revocationsOf(alpha), Date.now());
      await expect(answersOf(s, id)).resolves.toBe("owner");
    }, 60_000);

    it("keeps every account it migrates to its person alone, and none without one", async () => {
      const { drop, pool } = await scratchDatabase(alpha, sql);
      try {
        const all = loadMigrations();
        await migrate(
          pool,
          all.filter((m) => m.version < MIGRATION)
        );
        await pool.query(`
          INSERT INTO people (id, name, role, created_at, removed_at) VALUES ('ana', 'Ana', 'admin', 1, NULL), ('bia', 'Bia', 'owner', 1, NULL), ('caio', 'Caio', 'admin', 1, 5);
          INSERT INTO ai_accounts (id, provider, name, signed_in_at, created_at) VALUES ('a', 'anthropic', 'First', 2, 1), ('b', 'openai', 'Handed over', 4, 1), ('c', 'anthropic', 'Of one who left', 2, 1), ('d', 'anthropic', 'Never signed in to', NULL, 1);
          INSERT INTO activity (id, at, person_id, kind, target) VALUES ('1', 2, 'ana', 'ai.account_connected', 'a'), ('2', 2, 'ana', 'ai.account_connected', 'b'), ('3', 4, 'bia', 'ai.account_signed_in', 'b'), ('4', 2, 'caio', 'ai.account_connected', 'c')`);
        await migrate(pool, all);
        const { rows } = await pool.query(
          "SELECT id, owner, audience FROM ai_accounts ORDER BY id"
        );
        expect(rows).toStrictEqual([
          { audience: "owner", id: "a", owner: "ana" },
          { audience: "owner", id: "b", owner: "bia" },
        ]);
        await expect(
          pool.query("UPDATE ai_accounts SET audience = 'admins'")
        ).rejects.toThrow(/ai_accounts_audience_check/u);
      } finally {
        await drop();
      }
    }, 60_000);
  }
);
