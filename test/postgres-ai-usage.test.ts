// What each call outside an agent's answer spent (src/core/postgres/ai-usage.ts):
// what is kept of it, what a purge takes away and what the usage page adds up.
// That each way of asking counts, and for whom, is in postgres-ai-audience.
// Real PostgreSQL in Docker: only with POSTGRES_PROOF=1.
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import type { ReplyOutcome } from "../src/core/ai/service";
import { PostgresAdministration } from "../src/core/postgres/administration";
import { PostgresAiConnections } from "../src/core/postgres/ai-connections";
import { aiKeys } from "../src/core/postgres/ai-keys";
import { measured, recordAiUse } from "../src/core/postgres/ai-usage";
import type { AiUse } from "../src/core/postgres/ai-usage";
import { PostgresReports } from "../src/core/postgres/operations-reports";
import { noPrograms } from "./helpers/fake-claude";
import {
  cleanProof,
  connection,
  defaultRevocations,
  discardRevocations,
  FIXTURE,
  loadProof,
  prepareProof,
  startInstallation,
} from "./helpers/postgres-proof";
import type { ProofInstallation } from "./helpers/postgres-proof";

const { owner } = FIXTURE;
const bia = "person-bia";
const request = { input: [], instructions: "", maxOutputTokens: 1 };
const use = (more: Partial<AiUse> = {}): AiUse => ({
  at: 1,
  model: "small",
  ms: 5,
  personId: bia,
  purpose: "wiki",
  status: "ok",
  tokens: 10,
  ...more,
});
const calling = async (
  answer: ReplyOutcome,
  spent: (one: AiUse) => Promise<void>
): Promise<ReplyOutcome> => {
  const service = measured(
    {
      model: "small",
      provider: "openai",
      reply: async () => await Promise.resolve(answer),
    },
    { personId: bia, purpose: "dm-summary" },
    spent
  );
  return await service.reply(request, AbortSignal.timeout(1000));
};

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "what the AI spends outside the agents' answers",
  () => {
    let root = "";
    let alpha: ProofInstallation;
    let pool: Pool;
    let sql: Pool;

    const kept = async () => {
      const { rows } = await sql.query<{ person_id: string | null }>(
        "SELECT purpose, person_id, provider, model, tokens, status FROM ai_usage ORDER BY id"
      );
      return rows;
    };
    const spent = async (one: AiUse): Promise<void> => {
      await recordAiUse(pool, one);
    };
    const remove = async (): Promise<void> => {
      await sql.query("UPDATE people SET removed_at = 1 WHERE id = $1", [bia]);
    };

    beforeAll(async () => {
      root = path.join(mkdtempSync(path.join(tmpdir(), "pg-use-")), "proof");
      mkdirSync(root);
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("An installation is needed");
      }
      alpha = first;
      pool = await startInstallation(alpha);
      sql = new Pool(connection(alpha, "admin"));
      sql.on("error", () => {});
    }, 300_000);

    beforeEach(async () => {
      await sql.query("DELETE FROM ai_usage");
      await sql.query(
        "INSERT INTO people (id, name, role, created_at) VALUES ($1, 'Bia', 'member', 1) ON CONFLICT (id) DO UPDATE SET removed_at = NULL, purged_at = NULL",
        [bia]
      );
    });

    afterAll(async () => {
      await sql?.end();
      await pool?.end();
      if (existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      if (root !== "") {
        discardRevocations(defaultRevocations(root));
      }
    }, 120_000);

    it("keeps what a call spent, answered or not, and a missing count as unknown", async () => {
      const answer = { cut: false, ok: true, text: "Done", tokens: 0 } as const;
      await expect(calling(answer, spent)).resolves.toBe(answer);
      await calling({ ok: false, reason: "refusal", tokens: 7 }, spent);
      await calling({ ok: false, reason: "timeout" }, spent);
      const row = {
        model: "small",
        person_id: bia,
        provider: "openai",
        purpose: "dm-summary",
      };
      await expect(kept()).resolves.toStrictEqual([
        { ...row, status: "ok", tokens: 0 },
        { ...row, status: "failed", tokens: 7 },
        { ...row, status: "failed", tokens: null },
      ]);
    });

    it("gives the answer all the same when what it spent can't be kept", async () => {
      const closed = new Pool({ ...connection(alpha, "admin"), port: 1 });
      const usageFailed = vi.fn<(error: unknown) => void>();
      const ai = new PostgresAiConnections(closed, {
        keys: aiKeys(
          Buffer.from(alpha.secrets.serverKey, "base64"),
          alpha.identity.id
        ),
        programs: noPrograms(),
        usageFailed,
      });
      const answer = { cut: false, ok: true, text: "Done" } as const;
      await expect(
        calling(answer, async (one) => {
          await ai.spent(one);
        })
      ).resolves.toBe(answer);
      expect(usageFailed).toHaveBeenCalledOnce();
      await closed.end();
    });

    it("forgets whom a call was for with the rest of their data, not what it spent", async () => {
      await recordAiUse(pool, use());
      await recordAiUse(pool, use({ personId: owner }));
      await remove();
      await new PostgresAdministration(pool).purgePerson(owner, bia);
      // One still on its way when they went.
      await recordAiUse(pool, use());
      const rows = await kept();
      expect(rows.map((r) => r.person_id)).toStrictEqual([null, owner, null]);
    });

    it("waits for a purge under way before saying whom a call was for", async () => {
      await remove();
      const purge = await sql.connect();
      try {
        await purge.query("BEGIN");
        await purge.query("UPDATE people SET purged_at = 2 WHERE id = $1", [
          bia,
        ]);
        const writing = recordAiUse(pool, use());
        await vi.waitFor(async () => {
          const { rows } = await sql.query(
            "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE 'INSERT INTO ai_usage%'"
          );
          expect(rows).toHaveLength(1);
        });
        await purge.query("COMMIT");
        await writing;
      } finally {
        purge.release();
      }
      const rows = await kept();
      expect(rows.map((r) => r.person_id)).toStrictEqual([null]);
    });

    it("adds up this month's calls by what they were for, for everyone together", async () => {
      const reports = new PostgresReports(pool);
      const now = new Date(2027, 5, 17, 12).getTime();
      const month = new Date(2027, 5, 1).getTime();
      await expect(reports.usage(owner, now)).resolves.toMatchObject({
        others: [],
      });
      const uses: Partial<AiUse>[] = [
        { at: month, purpose: "dm-summary", tokens: 30 },
        { at: now, personId: owner, purpose: "channel-summary", tokens: 5 },
        { at: now, purpose: "thread-summary", tokens: undefined },
        { at: now, purpose: "document-question", tokens: 40 },
        { at: now, purpose: "document-catalogue", tokens: 2 },
        { at: now, purpose: "agent-draft", tokens: 9 },
        { at: now, purpose: "wiki", status: "failed", tokens: undefined },
        // Last month's, and one that ended after the page was asked for.
        { at: month - 1, purpose: "wiki", tokens: 900 },
        { at: now + 1, purpose: "wiki", tokens: 900 },
      ];
      for (const one of uses) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one at a time
        await recordAiUse(pool, use(one));
      }
      const usage = await reports.usage(owner, now);
      expect(usage.others).toStrictEqual([
        { calls: 2, tokens: 42, what: "documents" },
        { calls: 3, tokens: 35, what: "summaries" },
        { calls: 1, tokens: 9, what: "agents" },
        { calls: 1, what: "wiki" },
      ]);
      // The month's own total is still the agents' replies.
      expect(usage).toMatchObject({ replies: 0, total: 0 });
    });
  }
);
