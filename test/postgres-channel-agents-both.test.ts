// Two people changing the agents of one channel (docs/postgres-channels.md#fixed-agents): each says who comes in and
// who goes out, and the database applies it to whoever is there by then, under the channel's lock, asking again who
// may change it, which agents they see and who answers there. The two of them come through two servers of the same
// installation, so what makes them take turns is the database. Real PostgreSQL in Docker: only with POSTGRES_PROOF=1.
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { PostgresChannels } from "../src/core/postgres/channels";
import { PostgresChat } from "../src/core/postgres/chat";
import type { ChatDelivery } from "../src/core/postgres/chat";
import { serveChannels } from "../src/server/postgres-channels";
import type { PostgresChatPages } from "../src/server/postgres-chat";
import { setLang } from "../src/shared/lang";
import type { Conversation, PersonAccess } from "../src/shared/types";
import { waitFor } from "./helpers/postgres-page";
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

const OWNER = { id: FIXTURE.owner };
const ADMIN = { id: "person-admin" };
const MEMBER = { id: FIXTURE.member };
const NOT_YOURS =
  "Only whoever created the channel or an admin changes its name, topic, agents and settings.";

const refusal = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "ok";
};

// Only those agents, and that channel.
const picked = (agents: string[], id: string): PersonAccess => ({
  agents,
  channels: [id],
  mode: "picked",
  sectors: [],
});

type Answer = (call: {
  now: number;
  params: unknown;
  person: { id: string };
}) => Promise<unknown>;

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "two people changing the agents of a channel on PostgreSQL",
  () => {
    let alpha: ProofInstallation;
    let root = "";
    let sql: Pool;
    let serial = 0;
    const pools: Pool[] = [];

    // A server of the installation, and what each person's page heard from it.
    const server = async () => {
      const pool = await startInstallation(alpha);
      pools.push(pool);
      const heard = new Map<string, Conversation[]>();
      // The kind of everything said, to anyone.
      const said: string[] = [];
      const deliver = (out: ChatDelivery[]): void => {
        for (const { event, to } of out) {
          said.push(event.type);
          if (event.type === "conversation") {
            heard.set(to, [...(heard.get(to) ?? []), event.conversation]);
          }
        }
      };
      const chat = new PostgresChat(pool, {
        deliver,
        revocations: revocationsOf(alpha),
      });
      const answers = new Map<string, Answer>();
      const register = (method: string, answer: Answer): void => {
        answers.set(method, answer);
      };
      // oxlint-disable-next-line no-unsafe-type-assertion -- what serveChannels asks of the pages
      serveChannels({ chat, register } as unknown as PostgresChatPages, pool);
      // As a signed-in page asks it, params checked at the door.
      const members = async (
        who: { id: string },
        params: object
      ): Promise<void> => {
        await answers.get("setChannelMembers")?.({
          now: 1,
          params,
          person: who,
        });
      };
      return {
        channels: new PostgresChannels(pool, chat),
        chat,
        heard,
        members,
        said,
      };
    };
    let one: Awaited<ReturnType<typeof server>>;
    let two: Awaited<ReturnType<typeof server>>;

    // A new open channel of `maker` with those agents.
    const room = async (maker: { id: string }, agentIds: string[]) => {
      serial += 1;
      const id = await one.channels.createChannel(maker, {
        agentIds,
        name: `room-${serial}`,
      });
      await one.chat.idle();
      one.heard.clear();
      one.said.length = 0;
      return id;
    };
    const stored = async (id: string) => {
      const { rows } = await sql.query<{
        agent_ids: string[];
        answers: string | null;
        lead_agent_id: string | null;
      }>(
        "SELECT agent_ids, answers, lead_agent_id FROM conversations WHERE id = $1",
        [id]
      );
      return rows[0];
    };
    const agentsIn = async (id: string): Promise<string[] | undefined> => {
      const row = await stored(id);
      return row?.agent_ids.toSorted();
    };
    const access = async (
      who: { id: string },
      to: PersonAccess | null
    ): Promise<void> => {
      await sql.query("UPDATE people SET access = $2 WHERE id = $1", [
        who.id,
        to,
      ]);
    };
    // Each change asked while the channel is held, so all of them started from what it was; `meanwhile` happens
    // before the channel is let go.
    const atOnce = async (
      id: string,
      changes: (() => Promise<void>)[],
      meanwhile?: (c: PoolClient) => Promise<unknown>
    ): Promise<string[]> => {
      const hold = await sql.connect();
      try {
        await hold.query("BEGIN");
        await hold.query(
          "SELECT 1 FROM conversations WHERE id = $1 FOR UPDATE",
          [id]
        );
        const asked = Promise.all(
          changes.map(async (change) => await refusal(change()))
        );
        await waitFor(
          `${changes.length} waiting`,
          async () => {
            const { rowCount } = await sql.query(
              "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"
            );
            return (rowCount ?? 0) >= changes.length;
          },
          3000
        );
        await meanwhile?.(hold);
        await hold.query("COMMIT");
        return await asked;
      } finally {
        hold.release(true);
      }
    };

    beforeAll(async () => {
      root = path.join(mkdtempSync(path.join(tmpdir(), "pg-both-")), "proof");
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
        "INSERT INTO people (id, name, role, created_at) VALUES ($1, 'Caio', 'admin', 1)",
        [ADMIN.id]
      );
      await sql.query(
        `INSERT INTO agents (id, name, handle, created_at, updated_at, archived_at, testing)
         SELECT id, id, id, 1, 1, CASE WHEN id = 'agent-old' THEN 1 END, id = 'agent-new'
           FROM unnest($1::text[]) AS id`,
        [["agent-lia", "agent-rafa", "agent-nina", "agent-old", "agent-new"]]
      );
      one = await server();
      two = await server();
    }, 300_000);

    beforeEach(async () => {
      setLang("en");
      await access(MEMBER, null);
      await sql.query("UPDATE people SET role = 'admin' WHERE id = $1", [
        ADMIN.id,
      ]);
    });

    afterAll(async () => {
      setLang("pt");
      await Promise.all(
        [...pools, sql].map(async (pool) => {
          await pool?.end();
        })
      );
      if (existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      discardRevocations(defaultRevocations(root));
    }, 120_000);

    it("loses the first one's agent when each sends the whole list, as before", async () => {
      const id = await room(OWNER, ["agent-lia"]);
      await one.members(OWNER, { agentIds: ["agent-lia", "agent-rafa"], id });
      await two.members(ADMIN, { agentIds: ["agent-lia", "agent-nina"], id });
      await expect(agentsIn(id)).resolves.toStrictEqual([
        "agent-lia",
        "agent-nina",
      ]);
    });

    it("keeps both agents when each puts one at the same time", async () => {
      const id = await room(OWNER, ["agent-lia"]);
      await expect(
        atOnce(id, [
          async () => {
            await one.members(OWNER, { add: ["agent-rafa"], id });
          },
          async () => {
            await two.members(ADMIN, { add: ["agent-nina"], id });
          },
        ])
      ).resolves.toStrictEqual(["ok", "ok"]);
      await expect(agentsIn(id)).resolves.toStrictEqual([
        "agent-lia",
        "agent-nina",
        "agent-rafa",
      ]);
    });

    it("does both when one puts an agent and the other takes another out", async () => {
      const id = await room(OWNER, ["agent-lia"]);
      await expect(
        atOnce(id, [
          async () => {
            await one.members(OWNER, { add: ["agent-rafa"], id });
          },
          async () => {
            await two.members(ADMIN, { id, remove: ["agent-lia"] });
          },
        ])
      ).resolves.toStrictEqual(["ok", "ok"]);
      await expect(agentsIn(id)).resolves.toStrictEqual(["agent-rafa"]);
    });

    it("lets the last one stand over the same agent, and both pages show it", async () => {
      const id = await room(OWNER, ["agent-lia", "agent-rafa"]);
      const shown = async () => {
        await one.chat.idle();
        const row = await stored(id);
        expect(new Set(one.said)).toStrictEqual(new Set(["conversation"]));
        for (const who of [OWNER, ADMIN]) {
          expect(one.heard.get(who.id)?.at(-1)?.members).toStrictEqual(
            row?.agent_ids
          );
        }
        return row?.agent_ids;
      };
      await one.members(OWNER, { id, remove: ["agent-lia"] });
      await one.members(ADMIN, { add: ["agent-lia"], id });
      await expect(shown()).resolves.toStrictEqual(["agent-rafa", "agent-lia"]);
      await one.members(ADMIN, { add: ["agent-lia"], id });
      await one.members(OWNER, { id, remove: ["agent-lia"] });
      await expect(shown()).resolves.toStrictEqual(["agent-rafa"]);
    });

    it("says nothing when who comes in is there and who goes out is not", async () => {
      const id = await room(OWNER, ["agent-lia", "agent-rafa"]);
      const { rows: before } = await sql.query("SELECT id FROM messages");
      await one.members(OWNER, {
        add: ["agent-lia", "agent-lia"],
        id,
        remove: ["agent-nina", "agent-gone"],
      });
      await one.members(OWNER, { add: [], id });
      await one.chat.idle();
      expect(one.said).toStrictEqual([]);
      await expect(stored(id)).resolves.toMatchObject({
        agent_ids: ["agent-lia", "agent-rafa"],
      });
      const { rows: after } = await sql.query("SELECT id FROM messages");
      expect(after).toHaveLength(before.length);
    });

    it("neither puts nor takes out an agent the person doesn't see, set aside or in test", async () => {
      const id = await room(MEMBER, ["agent-lia", "agent-rafa"]);
      await sql.query(
        "UPDATE conversations SET agent_ids = agent_ids || '{agent-old}' WHERE id = $1",
        [id]
      );
      await access(MEMBER, picked(["agent-lia", "agent-old", "agent-new"], id));
      await one.members(MEMBER, {
        add: ["agent-nina", "agent-new", "agent-gone"],
        id,
        remove: ["agent-rafa", "agent-old"],
      });
      await expect(stored(id)).resolves.toMatchObject({
        agent_ids: ["agent-lia", "agent-rafa", "agent-old"],
      });
      // Not a word either, so nothing tells an agent they don't see from one that isn't.
      await one.chat.idle();
      expect(one.said).toStrictEqual([]);
      // What they do see goes, and the others keep their place.
      await one.members(MEMBER, { id, remove: ["agent-lia", "agent-rafa"] });
      await expect(stored(id)).resolves.toMatchObject({
        agent_ids: ["agent-rafa", "agent-old"],
      });
    });

    it("asks who may change it, and what they see, once the channel is theirs to change", async () => {
      const id = await room(MEMBER, ["agent-lia"]);
      await expect(
        atOnce(
          id,
          [
            async () => {
              await one.members(ADMIN, { add: ["agent-nina"], id });
            },
            async () => {
              await two.members(MEMBER, {
                add: ["agent-rafa"],
                id,
                remove: ["agent-lia"],
              });
            },
          ],
          async (c) => {
            await c.query("UPDATE people SET role = 'member' WHERE id = $1", [
              ADMIN.id,
            ]);
            await c.query("UPDATE people SET access = $2 WHERE id = $1", [
              MEMBER.id,
              picked(["agent-nina"], id),
            ]);
          }
        )
      ).resolves.toStrictEqual([NOT_YOURS, "ok"]);
      await expect(agentsIn(id)).resolves.toStrictEqual(["agent-lia"]);
    });

    it("answers only who is mentioned once the lead goes, even one chosen meanwhile", async () => {
      const id = await room(OWNER, ["agent-lia", "agent-rafa"]);
      const lead = {
        agent_ids: ["agent-lia", "agent-rafa"],
        answers: "lead",
        lead_agent_id: "agent-lia",
      };
      const choose = async (c: Pool | PoolClient): Promise<void> => {
        await c.query(
          "UPDATE conversations SET answers = 'lead', lead_agent_id = 'agent-lia' WHERE id = $1",
          [id]
        );
      };
      await choose(sql);
      await one.members(OWNER, { add: ["agent-nina"], id });
      await one.members(OWNER, { id, remove: ["agent-nina"] });
      await expect(stored(id)).resolves.toStrictEqual(lead);

      await sql.query(
        "UPDATE conversations SET answers = NULL, lead_agent_id = NULL WHERE id = $1",
        [id]
      );
      await expect(
        atOnce(
          id,
          [
            async () => {
              await one.members(OWNER, { id, remove: ["agent-lia"] });
            },
          ],
          choose
        )
      ).resolves.toStrictEqual(["ok"]);
      await expect(stored(id)).resolves.toStrictEqual({
        agent_ids: ["agent-rafa"],
        answers: "mention",
        lead_agent_id: null,
      });
    });

    it("refuses the list and the change together, or neither, and changes nothing", async () => {
      const id = await room(OWNER, ["agent-lia"]);
      for (const params of [
        { add: ["agent-rafa"], agentIds: ["agent-nina"], id },
        { agentIds: [], id, remove: ["agent-lia"] },
        { id },
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- one channel, in order
        await expect(refusal(one.members(OWNER, params))).resolves.toBe(
          "Invalid request (agentIds)."
        );
      }
      await one.chat.idle();
      expect(one.said).toStrictEqual([]);
      await expect(agentsIn(id)).resolves.toStrictEqual(["agent-lia"]);
    });
  }
);
