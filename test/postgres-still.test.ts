// What a service that makes a request wait asks before it sends anything
// (ReplyRequest.still, src/core/ai/service.ts): each way text leaves for a
// provider says no once its person lost it, or it changed, meanwhile. Agents'
// own answers are in postgres-ai-accounts.test.ts. Real PostgreSQL in Docker:
// only with POSTGRES_PROOF=1.
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { AgentService } from "../src/core/ai/service";
import { agentChat } from "../src/core/postgres/agent-chat";
import { ChannelSummaries } from "../src/core/postgres/channel-summaries";
import { DmSummaries } from "../src/core/postgres/dm-summaries";
import { DocumentQuestions } from "../src/core/postgres/document-questions";
import { PostgresDocuments } from "../src/core/postgres/documents";
import { ThreadSummaries } from "../src/core/postgres/thread-summaries";
import { PostgresWikiCuration } from "../src/core/postgres/wiki-curation";
import { PostgresWikiSources } from "../src/core/postgres/wiki-sources";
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

const { general, member, owner } = FIXTURE;
const data = Buffer.from("The ferry leaves at noon.").toString("base64");

// Asked while nothing changed, and again after `change`.
const asked = (change: () => Promise<unknown>) => {
  const said: (boolean | undefined)[] = [];
  const service: AgentService = {
    model: "fake",
    reply: async ({ still }) => {
      said.push(await still?.());
      await change();
      said.push(await still?.());
      return { cut: false, ok: true, text: "An answer" };
    },
  };
  return { said, service };
};
const attempt = async (work: Promise<unknown>): Promise<void> => {
  try {
    await work;
  } catch {
    // Refused by what changed, as it always was.
  }
};

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "what may still go to a provider",
  () => {
    let root = "";
    let pool: Pool;
    let wired: ReturnType<typeof agentChat>;

    const say = async (
      conversationId: string,
      text: string,
      by: string = owner
    ): Promise<string> => {
      const message = await wired.chat.sendMessage(
        { id: by },
        { conversationId, text }
      );
      return message?.id ?? "";
    };
    const rewrite = (id: string) => async () =>
      await pool.query(
        "UPDATE messages SET text = 'Taken back' WHERE id = $1",
        [id]
      );

    beforeAll(async () => {
      root = path.join(mkdtempSync(path.join(tmpdir(), "pg-still-")), "proof");
      mkdirSync(root);
      await prepareProof(root);
      const [alpha] = loadProof(root);
      if (alpha === undefined) {
        throw new Error("An installation is needed");
      }
      pool = await startInstallation(alpha);
      wired = agentChat(pool, {
        deliver: () => {},
        revocations: revocationsOf(alpha),
      });
    }, 300_000);

    afterAll(async () => {
      await pool?.end();
      if (existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      if (root !== "") {
        discardRevocations(defaultRevocations(root));
      }
    }, 120_000);

    it("stops a channel's summary when a message in it changed", async () => {
      const id = await say(general, "The plan is blue");
      const { said, service } = asked(rewrite(id));
      await attempt(
        new ChannelSummaries(pool, service).generate(owner, general, null)
      );
      expect(said).toStrictEqual([true, false]);
    });

    it("stops a thread's summary when a message in it changed", async () => {
      const id = await say(general, "The plan is red");
      const { said, service } = asked(rewrite(id));
      await attempt(new ThreadSummaries(pool, service).summarize(owner, id));
      expect(said).toStrictEqual([true, false]);
    });

    it("stops a private chat's summary when its person may no longer ask, not when they go on writing", async () => {
      const agent = await wired.agents.create(owner, {
        handle: "still",
        name: "Still",
      });
      const dm = await wired.agents.openDm(member, agent.id);
      await say(dm.id, "Mine alone", member);
      const more = asked(async () => await say(dm.id, "And more", member));
      await attempt(
        new DmSummaries(pool, wired.chat, more.service).generate(member, dm.id)
      );
      expect(more.said).toStrictEqual([true, true]);
      const { said, service } = asked(
        async () => await wired.agents.archive(owner, agent.id, true)
      );
      await attempt(
        new DmSummaries(pool, wired.chat, service).generate(member, dm.id)
      );
      expect(said).toStrictEqual([true, false]);
    });

    it("stops a question about documents, and the reading of one just sent, when the file is gone", async () => {
      const docs = new PostgresDocuments(pool);
      const folder = await docs.saveFolder(owner, {
        name: "Timetable",
        parentId: null,
        rule: "",
      });
      const doc = await docs.add(owner, {
        data,
        folderId: folder.value.id,
        name: "ferry.txt",
      });
      const question = asked(async () => await docs.trash(owner, doc.id));
      await attempt(
        new DocumentQuestions(pool, question.service).ask(owner, {
          consent: true,
          docId: doc.id,
          q: "When does the ferry leave?",
        })
      );
      expect(question.said).toStrictEqual([true, false]);

      const arrival = asked(
        async () =>
          await pool.query(
            "UPDATE documents SET trashed_at = 1 WHERE name = 'arrived.txt'"
          )
      );
      await attempt(
        new PostgresDocuments(pool, { service: arrival.service }).arrive(
          member,
          { consent: true, data, name: "arrived.txt" }
        )
      );
      expect(arrival.said).toStrictEqual([true, false]);
    });

    it("stops a page written from a source that was removed", async () => {
      const source = await new PostgresWikiSources(pool).addNote(owner, {
        text: "The ferry leaves at noon.",
        title: "Ferry",
      });
      const { said, service } = asked(
        async () =>
          await pool.query("DELETE FROM wiki_sources WHERE id = $1", [
            source.id,
          ])
      );
      await attempt(
        new PostgresWikiCuration(pool, service).generate(owner, source.id)
      );
      expect(said).toStrictEqual([true, false]);
    });
  }
);
