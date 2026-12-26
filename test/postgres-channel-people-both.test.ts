// Who reads a closed channel, changed by who comes in and who goes out (docs/postgres-channels.md#who-reads-a-channel):
// the database applies it to whoever is there by then, under the channel's lock, asking again who may change it. Each
// person may do that way exactly what they may with the whole list. The two servers are of the same installation, so
// what makes them take turns is the database. Real PostgreSQL in Docker: only with POSTGRES_PROOF=1.
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { PostgresChannels } from "../src/core/postgres/channels";
import { PostgresChat } from "../src/core/postgres/chat";
import type { ChatDelivery } from "../src/core/postgres/chat";
import { answerRpc } from "../src/core/postgres/server-messages";
import { setLang } from "../src/shared/lang";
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
const ANA = { id: "ana" };
const BRUNO = { id: "bruno" };
const CARLA = { id: "carla" };
const DAVI = { id: "davi" };
const GONE = { id: "gone" };
const NOT_YOURS =
  "Only whoever created the channel or an admin changes its name, topic, agents and settings.";
const OPEN =
  "This channel is open to everyone now. To choose who reads it, close it first.";

const refusal = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "ok";
};

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "who comes in and who goes out of a closed channel on PostgreSQL",
  () => {
    let alpha: ProofInstallation;
    let root = "";
    let sql: Pool;
    let serial = 0;
    const pools: Pool[] = [];

    const server = async () => {
      const pool = await startInstallation(alpha);
      pools.push(pool);
      const said: string[] = [];
      const chat = new PostgresChat(pool, {
        deliver: (out: ChatDelivery[]) => {
          said.push(...out.map(({ event, to }) => `${to} ${event.type}`));
        },
        revocations: revocationsOf(alpha),
      });
      return {
        channels: new PostgresChannels(pool, chat),
        chat,
        // As a signed-in page asks it, params checked at the door.
        people: async (who: { id: string }, params: object): Promise<void> => {
          await answerRpc(chat, who, "setChannelPeople", params);
        },
        // What was said, to whom, in order.
        said,
      };
    };
    let one: Awaited<ReturnType<typeof server>>;
    let two: Awaited<ReturnType<typeof server>>;

    // A channel Ana looks after: closed to her and `people`, or open to everyone.
    const room = async (people?: string[]): Promise<string> => {
      serial += 1;
      const id = await one.channels.createChannel(ANA, {
        name: `room-${serial}`,
        ...(people && { people }),
      });
      await one.chat.idle();
      one.said.length = 0;
      return id;
    };
    const stored = async (id: string) => {
      const { rows } = await sql.query<{
        closed: boolean;
        created_by: string;
        people: string[];
      }>(
        `SELECT closed, created_by,
                ARRAY(SELECT person_id FROM conversation_people WHERE conversation_id = c.id ORDER BY person_id) AS people
           FROM conversations c WHERE id = $1`,
        [id]
      );
      return rows[0];
    };
    const readers = async (id: string): Promise<string[] | undefined> => {
      const row = await stored(id);
      return row?.people;
    };
    const revocations = async (id: string): Promise<number> => {
      const { rowCount } = await sql.query(
        "SELECT 1 FROM channel_revocations WHERE conversation_id = $1",
        [id]
      );
      return rowCount ?? 0;
    };
    const suspend = async (
      who: { id: string },
      on: boolean,
      c: Pool | PoolClient = sql
    ): Promise<void> => {
      await c.query("UPDATE people SET suspended_at = $2 WHERE id = $1", [
        who.id,
        on ? 1 : null,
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
      root = path.join(mkdtempSync(path.join(tmpdir(), "pg-people-")), "proof");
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
        `INSERT INTO people (id, name, role, created_at, removed_at)
         SELECT id, id, CASE WHEN id = $2 THEN 'admin' ELSE 'member' END, 1, CASE WHEN id = $3 THEN 1 END
           FROM unnest($1::text[]) AS id`,
        [
          [ADMIN, ANA, BRUNO, CARLA, DAVI, GONE].map((p) => p.id),
          ADMIN.id,
          GONE.id,
        ]
      );
      one = await server();
      two = await server();
    }, 300_000);

    beforeEach(async () => {
      setLang("en");
      await sql.query("UPDATE people SET suspended_at = NULL");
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

    it("brings back whoever left when the whole list from before is sent, as before", async () => {
      const id = await room(["bruno", "carla"]);
      await one.channels.leaveChannel(BRUNO, { id });
      await one.people(ANA, { id, people: ["ana", "bruno", "carla", "davi"] });
      await expect(readers(id)).resolves.toStrictEqual([
        "ana",
        "bruno",
        "carla",
        "davi",
      ]);
    });

    it("keeps out whoever leaves at the same moment, and does all that was asked at once", async () => {
      const id = await room(["bruno", "carla"]);
      await expect(
        atOnce(id, [
          async () => {
            await one.people(ANA, { add: ["davi"], id });
          },
          async () => {
            await two.channels.leaveChannel(BRUNO, { id });
          },
        ])
      ).resolves.toStrictEqual(["ok", "ok"]);
      await expect(readers(id)).resolves.toStrictEqual([
        "ana",
        "carla",
        "davi",
      ]);
      await expect(
        atOnce(id, [
          async () => {
            await one.people(ANA, { add: ["bruno"], id });
          },
          async () => {
            await two.people(ANA, { id, remove: ["carla"] });
          },
        ])
      ).resolves.toStrictEqual(["ok", "ok"]);
      await expect(readers(id)).resolves.toStrictEqual([
        "ana",
        "bruno",
        "davi",
      ]);
    });

    it("tells whoever goes out, records it, and starts whoever comes in from now", async () => {
      const id = await room(["bruno", "carla"]);
      await one.chat.sendMessage(ANA, {
        conversationId: id,
        text: "said before",
      });
      await one.chat.idle();
      one.said.length = 0;
      const before = await revocations(id);
      await one.people(ANA, { add: ["davi"], id, remove: ["bruno"] });
      await one.chat.idle();
      expect(one.said.toSorted()).toStrictEqual([
        "ana conversation",
        "bruno conversation_removed",
        "carla conversation",
        "davi conversation",
      ]);
      await expect(revocations(id)).resolves.toBe(before + 1);
      const { rows } = await sql.query(
        `SELECT person_id, joined_after_seq = (SELECT max(seq) FROM messages WHERE conversation_id = $1) AS from_now
           FROM conversation_people WHERE conversation_id = $1 ORDER BY person_id`,
        [id]
      );
      expect(rows).toStrictEqual([
        { from_now: false, person_id: "ana" },
        { from_now: false, person_id: "carla" },
        { from_now: true, person_id: "davi" },
      ]);
    });

    it("changes nothing and says nothing when who comes in is there and who goes out is not", async () => {
      const id = await room(["bruno"]);
      const before = await revocations(id);
      await one.people(ANA, {
        add: ["bruno", "bruno"],
        id,
        remove: ["davi", "nobody"],
      });
      await one.people(ANA, { add: [], id });
      await one.chat.idle();
      expect(one.said).toStrictEqual([]);
      await expect(revocations(id)).resolves.toBe(before);
      await expect(readers(id)).resolves.toStrictEqual(["ana", "bruno"]);
    });

    it.each([
      { may: true, name: "whoever looks after it", who: ANA },
      { may: false, name: "someone in it", who: BRUNO },
      { may: false, name: "someone outside it", who: DAVI },
      { may: false, name: "an admin outside it", who: ADMIN },
      { may: false, name: "the owner outside it", who: OWNER },
      { may: false, name: "someone removed", who: GONE },
    ])("lets $name do just what the whole list lets them", async (role) => {
      const inside = ["ana", "bruno", "carla"];
      /* oxlint-disable no-await-in-loop -- one after another, each in two channels that start the same */
      for (const { add = [], remove = [] } of [
        { add: ["davi"] },
        { remove: ["bruno"] },
        // Whoever looks after it, someone suspended, whoever isn't here and themselves.
        { remove: ["ana"] },
        { remove: ["carla"] },
        { add: ["gone", "nobody"] },
        { add: [role.who.id] },
        { remove: [role.who.id] },
      ] as { add?: string[]; remove?: string[] }[]) {
        await suspend(CARLA, false);
        const change = await room(["bruno", "carla"]);
        const list = await room(["bruno", "carla"]);
        await suspend(CARLA, true);
        const byChange = await refusal(
          one.people(role.who, { add, id: change, remove })
        );
        const byList = await refusal(
          one.people(role.who, {
            id: list,
            people: [...inside, ...add].filter((id) => !remove.includes(id)),
          })
        );
        expect(byChange).toBe(byList);
        expect(byChange === "ok").toBe(role.may);
        const after = await stored(change);
        await expect(stored(list)).resolves.toStrictEqual(after);
        expect(after).toMatchObject({ closed: true, created_by: "ana" });
        // Whatever is asked, whoever looks after it and someone suspended stay.
        expect(after?.people).toStrictEqual(
          expect.arrayContaining(["ana", "carla"])
        );
        expect(role.may ? inside : after?.people).toStrictEqual(inside);
      }
      /* oxlint-enable no-await-in-loop */
    });

    it("asks who may change it, and who is here, once the channel is theirs to change", async () => {
      const passed = await room(["bruno", "carla"]);
      await expect(
        atOnce(
          passed,
          [
            async () => {
              await one.people(ANA, { add: ["davi"], id: passed });
            },
          ],
          async (c) => {
            await c.query(
              "UPDATE conversations SET created_by = 'bruno' WHERE id = $1",
              [passed]
            );
          }
        )
      ).resolves.toStrictEqual([NOT_YOURS]);
      await expect(readers(passed)).resolves.toStrictEqual([
        "ana",
        "bruno",
        "carla",
      ]);

      const id = await room(["bruno", "carla"]);
      await expect(
        atOnce(
          id,
          [
            async () => {
              await one.people(ANA, {
                add: ["davi"],
                id,
                remove: ["bruno", "carla"],
              });
            },
          ],
          async (c) => {
            await suspend(DAVI, true, c);
            await suspend(CARLA, true, c);
          }
        )
      ).resolves.toStrictEqual(["ok"]);
      await expect(readers(id)).resolves.toStrictEqual(["ana", "carla"]);
    });

    it("never closes an open channel, and says so", async () => {
      const id = await room();
      for (const [who, change, answer] of [
        [ANA, { add: ["bruno"] }, OPEN],
        [ANA, { remove: ["carla"] }, OPEN],
        [ADMIN, { add: ["bruno"], remove: ["carla"] }, OPEN],
        [BRUNO, { add: ["bruno"] }, NOT_YOURS],
      ] as const) {
        // oxlint-disable-next-line no-await-in-loop -- one channel, in order
        await expect(refusal(one.people(who, { ...change, id }))).resolves.toBe(
          answer
        );
      }
      // Opened while the change waited.
      const alone = await room([]);
      await expect(
        atOnce(
          alone,
          [
            async () => {
              await one.people(ANA, { add: ["bruno"], id: alone });
            },
          ],
          async (c) => {
            await c.query(
              "DELETE FROM conversation_people WHERE conversation_id = $1",
              [alone]
            );
            await c.query(
              "UPDATE conversations SET closed = false WHERE id = $1",
              [alone]
            );
          }
        )
      ).resolves.toStrictEqual([OPEN]);
      await one.chat.idle();
      expect(one.said).toStrictEqual([]);
      const open = { closed: false, created_by: "ana", people: [] };
      await expect(stored(id)).resolves.toStrictEqual(open);
      await expect(stored(alone)).resolves.toStrictEqual(open);
    });

    it("closes with a list, and opens with null only while no one else was in it", async () => {
      const id = await room();
      await one.people(ANA, { id, people: ["ana"] });
      await expect(stored(id)).resolves.toMatchObject({
        closed: true,
        people: ["ana"],
      });
      await one.people(ANA, { add: null, id, people: null });
      await expect(stored(id)).resolves.toMatchObject({ closed: false });
      await one.people(ANA, { id, people: ["ana", "bruno"] });
      await expect(
        refusal(one.people(ANA, { id, people: null }))
      ).resolves.toMatch(/^A closed group that had other people/u);
      await expect(readers(id)).resolves.toStrictEqual(["ana", "bruno"]);
    });

    it("refuses the list and the change together, or neither, and changes nothing", async () => {
      const id = await room([]);
      for (const params of [
        { add: ["davi"], id, people: ["bruno"] },
        // Never open to everyone beside a change.
        { add: ["davi"], id, people: null },
        { id, people: null, remove: [] },
        { add: null, id, remove: null },
        { id },
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- one channel, in order
        await expect(refusal(one.people(ANA, params))).resolves.toBe(
          "Invalid request (people)."
        );
      }
      await one.chat.idle();
      expect(one.said).toStrictEqual([]);
      await expect(stored(id)).resolves.toMatchObject({
        closed: true,
        people: ["ana"],
      });
    });

    it("leaves as they are a pair, and a channel set aside", async () => {
      const pair = await one.channels.openPair(ANA, { personId: "bruno" });
      await one.people(ANA, { add: ["davi"], id: pair, remove: ["bruno"] });
      await expect(readers(pair)).resolves.toStrictEqual(["ana", "bruno"]);
      const id = await room([]);
      await one.channels.leaveChannel(ANA, { id });
      await expect(
        refusal(one.people(ANA, { add: ["davi"], id }))
      ).resolves.toBe("This group is set aside. Bring it back to write here.");
      await expect(readers(id)).resolves.toStrictEqual(["ana"]);
    });
  }
);
