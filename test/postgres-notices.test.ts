// What a person has to read "For you" on PostgreSQL (src/core/postgres/notices.ts): whom a channel message calls, who
// follows a thread, what reading it on one device does on the others, and that it is gone with the conversation. It
// starts a real PostgreSQL server in Docker, so it runs only with POSTGRES_PROOF=1. No AI service is involved: the hooks
// agents plug in through are the test's own.
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PostgresAdministration } from "../src/core/postgres/administration";
import type { AgentGate, ChatDelivery } from "../src/core/postgres/chat";
import { PostgresChat } from "../src/core/postgres/chat";
import { inboxFor } from "../src/core/postgres/inbox";
import { PostgresMessageEdits } from "../src/core/postgres/message-edits";
import { seeConversation } from "../src/core/postgres/notices";
import { readNotices } from "../src/core/postgres/notices-to-read";
import { PostgresPeople } from "../src/core/postgres/people";
import { transaction } from "../src/core/postgres/transaction";
import { PostgresChatPages } from "../src/server/postgres-chat";
import { INBOX_NOTICES } from "../src/shared/inbox-notices";
import type { Snapshot } from "../src/shared/rpc";
import type { Inbox, InboxNotice, Message } from "../src/shared/types";
import type { Page } from "./helpers/postgres-page";
import { openPage, waitFor } from "./helpers/postgres-page";
import type { ProofInstallation } from "./helpers/postgres-proof";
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

const PROOF = process.env.POSTGRES_PROOF === "1";
const LOCAL = "http://127.0.0.1";
const COUNT_ROWS = "SELECT 1 FROM message_notices WHERE person_id = $1";
const NAMES = [
  "Ana",
  "Bia",
  "Caio",
  "Davi",
  "Elis",
  "Fabio",
  "Gil",
  "Hana",
  "Igor",
  "Julia",
  "Kim",
  "Lara",
  "Mel",
  "Nina",
  "Otto",
  "Pia",
  "Quim",
  "Rui",
  "Sol",
  "Tom",
  "Uma",
  "Vera",
  "Will",
  "Xena",
  "Yara",
  "Zeca",
];

// How many times a page was told to read the inbox again.
const hints = (page: Page): number =>
  page.events().filter((e) => e.type === "inbox").length;

describe.skipIf(!PROOF)("messages to read on PostgreSQL", () => {
  let root = "";
  let alpha: ProofInstallation;
  // The migration credentials, for looking from outside the application.
  let sql: Pool;
  let pool: Pool;
  let n = 0;

  const heard: ChatDelivery[] = [];
  let chat: PostgresChat;
  let edits: PostgresMessageEdits;

  interface Someone {
    id: string;
    // What calls them in a message.
    at: string;
  }

  // A member with a name of their own, so "@name" is nobody else.
  const newcomer = async (
    role: "member" | "admin" = "member"
  ): Promise<Someone> => {
    const name = `${NAMES[n % NAMES.length]}${(n += 1)}`;
    const { code } = await new PostgresAdministration(pool).createInvite(
      FIXTURE.owner,
      { role }
    );
    const out = await new PostgresPeople(pool).join(code, name);
    if ("error" in out) {
      throw new Error(out.error);
    }
    return { id: out.person.id, at: `@${name.toLowerCase()}` };
  };

  // A channel of its own for each test: closed with these people in it, or open to everyone.
  const room = async (people: Someone[] | null): Promise<string> => {
    const id = `conversation-notices-${(n += 1)}`;
    await sql.query(
      `INSERT INTO conversations (id, kind, name, created_by, created_at) VALUES ($1, 'channel', $1, $2, $3)`,
      [id, FIXTURE.owner, Date.now()]
    );
    if (people) {
      await chat.setChannelPeople(
        { id: FIXTURE.owner },
        { id, people: people.map((p) => p.id) }
      );
    }
    await quiet();
    return id;
  };

  // Every event so far went out, and counts for nothing below.
  const quiet = async (): Promise<void> => {
    await chat.idle();
    heard.length = 0;
  };

  const say = async (
    who: Someone,
    conversationId: string,
    text: string,
    threadId?: string
  ): Promise<Message> => {
    const m = await chat.sendMessage(
      { id: who.id },
      { conversationId, text, ...(threadId === undefined ? {} : { threadId }) }
    );
    await chat.idle();
    if (!m) {
      throw new Error("Not written");
    }
    return m;
  };
  const gate: AgentGate = {
    allowed: async () => true,
    written: async () => {},
  };
  const answer = async (
    conversationId: string,
    text: string,
    threadId?: string,
    notify?: string[]
  ): Promise<Message> => {
    const m = await chat.agentMessage(
      {
        conversationId,
        agentId: "agent-1",
        text,
        ...(threadId === undefined ? {} : { threadId }),
      },
      { ...gate, ...(notify ? { notify: new Set(notify) } : {}) }
    );
    await chat.idle();
    if (!m) {
      throw new Error("Not written");
    }
    return m;
  };

  const inbox = async (who: Someone): Promise<Inbox> =>
    await inboxFor(
      pool,
      { waitingFor: async () => [], datesFor: async () => [] },
      who.id
    );
  const toRead = async (who: Someone): Promise<InboxNotice[]> => {
    const { notices = [] } = await inbox(who);
    return notices;
  };
  const said = async (who: Someone): Promise<string[]> => {
    const all = await toRead(who);
    return all.map((x) => `${x.why} ${x.text}`);
  };
  const kept = async (who: Someone): Promise<number | null> => {
    const { rowCount } = await sql.query(COUNT_ROWS, [who.id]);
    return rowCount;
  };
  const told = (): string[] =>
    heard
      .filter((d) => d.event.type === "inbox")
      .map((d) => d.to)
      .toSorted();
  const owner: Someone = { id: FIXTURE.owner, at: "" };

  beforeAll(async () => {
    process.env.TUCANO_LOCALE = "en";
    root = path.join(mkdtempSync(path.join(tmpdir(), "pg-notices-")), "proof");
    mkdirSync(root);
    await prepareProof(root);
    const [installation] = loadProof(root, ["alpha"]);
    if (!installation) {
      throw new Error("No installation");
    }
    alpha = installation;
    sql = new Pool(connection(alpha, "admin"));
    sql.on("error", () => {});
    pool = await startInstallation(alpha);
    chat = new PostgresChat(pool, {
      revocations: revocationsOf(alpha),
      deliver: (out) => {
        heard.push(...out);
      },
      agents: {
        service: () => "unavailable",
        sent: async () => {},
        committed: () => {},
      },
    });
    edits = new PostgresMessageEdits(pool, chat, () => {});
  }, 300_000);

  afterAll(async () => {
    await pool?.end().catch(() => {});
    await sql?.end().catch(() => {});
    if (root && existsSync(path.join(root, "proof.json"))) {
      await cleanProof(root);
    }
    if (root) {
      discardRevocations(defaultRevocations(root));
    }
  }, 120_000);

  it("tells whoever a channel message calls by name, and no one else", async () => {
    const [ana, bia, caio] = [
      await newcomer(),
      await newcomer(),
      await newcomer(),
    ];
    const id = await room([ana, bia, caio]);
    const m = await say(
      ana,
      id,
      `${bia.at}, can you look?  \n\n Thanks. ${ana.at}`
    );
    await expect(toRead(bia)).resolves.toStrictEqual([
      {
        id: m.id,
        conversationId: id,
        author: { kind: "person", id: ana.id },
        why: "mention",
        text: `${bia.at}, can you look? Thanks. ${ana.at}`,
        at: m.at,
      },
    ]);
    // Not whoever wrote it, even naming themselves, and not the others in the channel.
    await expect(toRead(ana)).resolves.toStrictEqual([]);
    await expect(toRead(caio)).resolves.toStrictEqual([]);
    expect(told()).toStrictEqual([bia.id]);
  });

  it("calls no one with a name inside code, a name an agent answers by, or one two people share", async () => {
    const [ana, bia] = [await newcomer(), await newcomer()];
    const id = await room([ana, bia]);
    await say(ana, id, `the log says \`${bia.at}\``);
    await sql.query(
      `INSERT INTO agents (id, name, handle, created_at, updated_at) VALUES ($1, $1, $2, 1, 1)`,
      [`agent-${bia.at.slice(1)}`, bia.at.slice(1)]
    );
    await say(ana, id, `${bia.at}, sum this up`);
    await expect(toRead(bia)).resolves.toStrictEqual([]);
    // Deleted, the agent's name is the person's again.
    await sql.query(`UPDATE agents SET archived_at = 2 WHERE handle = $1`, [
      bia.at.slice(1),
    ]);
    await say(ana, id, `${bia.at}, now you`);
    await expect(said(bia)).resolves.toStrictEqual([
      `mention ${bia.at}, now you`,
    ]);
  });

  it("tells whoever follows a thread of each answer in it: who began it, who wrote in it and who was called there", async () => {
    const [ana, bia, caio, davi] = [
      await newcomer(),
      await newcomer(),
      await newcomer(),
      await newcomer(),
    ];
    const id = await room([ana, bia, caio, davi]);
    const start = await say(ana, id, `shall we? ${davi.at}`);
    await say(bia, id, "yes", start.id);
    await quiet();
    const reply = await say(caio, id, "me too", start.id);
    expect(told()).toStrictEqual([ana.id, bia.id, davi.id].toSorted());
    await expect(toRead(bia)).resolves.toStrictEqual([
      {
        id: reply.id,
        conversationId: id,
        threadId: start.id,
        author: { kind: "person", id: caio.id },
        why: "reply",
        text: "me too",
        at: reply.at,
      },
    ]);
    await expect(said(ana)).resolves.toStrictEqual([
      "reply me too",
      "reply yes",
    ]);
    await expect(said(davi)).resolves.toStrictEqual([
      "reply me too",
      "reply yes",
      `mention shall we? ${davi.at}`,
    ]);
    // Whoever wrote the last one is told of the next; the owner, who reads the channel and follows nothing, of none.
    await say(ana, id, "settled", start.id);
    await expect(said(caio)).resolves.toStrictEqual(["reply settled"]);
    await expect(toRead(owner)).resolves.not.toContainEqual(
      expect.objectContaining({ conversationId: id })
    );
  });

  it("says once that a message both calls someone and answers in their thread", async () => {
    const [ana, bia] = [await newcomer(), await newcomer()];
    const id = await room([ana, bia]);
    const start = await say(ana, id, "anyone?");
    await say(bia, id, `${ana.at}, me`, start.id);
    await expect(said(ana)).resolves.toStrictEqual([`mention ${ana.at}, me`]);
    expect(told()).toStrictEqual([ana.id]);
  });

  it("counts an agent's answer like anyone's, but a routine's only for whoever watches it", async () => {
    const [ana, bia] = [await newcomer(), await newcomer()];
    const id = await room([ana, bia]);
    const start = await say(ana, id, "how many?");
    await say(bia, id, "I want to know too", start.id);
    await answer(id, "forty", start.id);
    await expect(said(bia)).resolves.toStrictEqual(["reply forty"]);
    await answer(id, "forty one", start.id, [ana.id]);
    await expect(said(bia)).resolves.toStrictEqual(["reply forty"]);
    await expect(said(ana)).resolves.toStrictEqual([
      "reply forty one",
      "reply forty",
      "reply I want to know too",
    ]);
  });

  it("leaves what a routine says to whoever watches it", async () => {
    const [ana, bia] = [await newcomer(), await newcomer()];
    const id = await room([ana, bia]);
    const agent = `agent-notices-${(n += 1)}`;
    await sql.query(
      `INSERT INTO agents (id, name, handle, created_at, updated_at) VALUES ($1, $1, $1, 1, 1)`,
      [agent]
    );
    await sql.query("UPDATE conversations SET agent_ids = $2 WHERE id = $1", [
      id,
      [agent],
    ]);
    await sql.query(
      `INSERT INTO routines (id, name, agent_id, conversation_id, owner, prompt, days, time, enabled, created_at)
       VALUES ($1, 'Notes', $1, $2, $3, $4, '[1]', '12:00', true, 1)`,
      [agent, id, ana.id, `Ask ${bia.at} for the numbers`]
    );
    const answering = new PostgresChat(pool, {
      revocations: revocationsOf(alpha),
      deliver: (out) => {
        heard.push(...out);
      },
      agents: {
        service: () => "available",
        sent: async (c, { conversation, message, person }) => {
          await c.query(
            `INSERT INTO agent_replies (id, agent_id, conversation_id, request_id, requested_by, created_at) VALUES ($1, $1, $2, $3, $4, 1)`,
            [agent, conversation.id, message.id, person.id]
          );
        },
        committed: () => {},
      },
    });
    const asked = await answering.runRoutine({ id: ana.id }, agent);
    await answering.idle();
    expect(asked?.text).toContain(bia.at);
    await expect(toRead(bia)).resolves.toStrictEqual([]);
    expect(told()).toStrictEqual([]);
  });

  it("says nothing of a message outside threads to whoever has the channel open, who follows its thread all the same", async () => {
    const [ana, bia] = [await newcomer(), await newcomer()];
    const id = await room([ana, bia]);
    await chat.view({ id: bia.id }, id);
    await quiet();
    const start = await say(ana, id, `${bia.at}, look`);
    await expect(toRead(bia)).resolves.toStrictEqual([]);
    expect(told()).toStrictEqual([]);
    // An open channel shows only that a thread grew: what was said in it waits.
    await say(ana, id, "and this", start.id);
    await say(ana, id, `and you, ${bia.at}?`, start.id);
    await expect(said(bia)).resolves.toStrictEqual([
      `mention and you, ${bia.at}?`,
      "reply and this",
    ]);
    chat.unview({ id: bia.id }, id);
  });

  it("leaves a direct conversation to its own count", async () => {
    const [ana, bia] = [await newcomer(), await newcomer()];
    const id = `conversation-notices-pair-${(n += 1)}`;
    await sql.query(
      `INSERT INTO conversations (id, kind, name, closed, pair, created_by, created_at) VALUES ($1, 'channel', $1, true, true, $2, 1)`,
      [id, ana.id]
    );
    await sql.query(
      "INSERT INTO conversation_people (conversation_id, person_id, joined_at) SELECT $1, unnest($2::text[]), 1",
      [id, [ana.id, bia.id]]
    );
    await say(ana, id, `${bia.at}, hi`);
    await expect(toRead(bia)).resolves.toStrictEqual([]);
    const { rowCount } = await sql.query(
      "SELECT 1 FROM unread u JOIN messages m ON m.id = u.message_id WHERE m.conversation_id = $1",
      [id]
    );
    expect(rowCount).toBe(1);
  });

  it("opening the channel reads what called me there, not what was said in its threads", async () => {
    const [ana, bia, caio] = [
      await newcomer(),
      await newcomer(),
      await newcomer(),
    ];
    const [id, other] = [await room([ana, bia, caio]), await room([ana, bia])];
    const start = await say(ana, id, `${bia.at}, ${caio.at}, one`);
    await say(ana, id, `${bia.at}, two`, start.id);
    await say(ana, other, `${bia.at}, elsewhere`);
    await quiet();
    await chat.markRead({ id: bia.id }, { conversationId: id });
    await chat.idle();
    await expect(said(bia)).resolves.toStrictEqual([
      `mention ${bia.at}, elsewhere`,
      `mention ${bia.at}, two`,
    ]);
    await expect(said(caio)).resolves.toHaveLength(2);
    // Every device of theirs hears it, once: opening it again changes nothing.
    expect(told()).toStrictEqual([bia.id]);
    await chat.markRead({ id: bia.id }, { conversationId: id });
    await chat.idle();
    expect(told()).toStrictEqual([bia.id]);
  });

  it("marks as read only what is mine, and says whether anything changed", async () => {
    const [ana, bia, caio] = [
      await newcomer(),
      await newcomer(),
      await newcomer(),
    ];
    const id = await room([ana, bia, caio]);
    const m = await say(ana, id, `${bia.at} ${caio.at}`);
    await expect(
      readNotices(pool, caio.id, { ids: ["no-such-message"] }, 10)
    ).resolves.toBeFalsy();
    await expect(
      readNotices(pool, ana.id, { ids: [m.id] }, 10)
    ).resolves.toBeFalsy();
    await expect(
      readNotices(pool, caio.id, { ids: [] }, 10)
    ).resolves.toBeFalsy();
    await expect(toRead(bia)).resolves.toHaveLength(1);
    await expect(
      readNotices(pool, bia.id, { ids: [m.id, m.id] }, 10)
    ).resolves.toBeTruthy();
    await expect(toRead(bia)).resolves.toStrictEqual([]);
    await expect(toRead(caio)).resolves.toHaveLength(1);
    await expect(
      readNotices(pool, bia.id, { ids: [m.id] }, 11)
    ).resolves.toBeFalsy();
  });

  it.each<[string, (db: Pool, id: string, of: string[]) => Promise<boolean>]>([
    [
      "listed",
      async (db, id, [, ...ids]) => await readNotices(db, id, { ids }, 9),
    ],
    [
      "of a channel",
      async (db, id, [channel = ""]) =>
        await transaction(
          db,
          async (c) => await seeConversation(c, id, channel, 9)
        ),
    ],
  ])(
    "takes the notices %s in one order, for two devices never to wait for one another",
    async (_which, readThem) => {
      const [ana, bia] = [await newcomer(), await newcomer()];
      const id = await room([ana, bia]);
      const sent = [
        await say(ana, id, `${bia.at}, one`),
        await say(ana, id, `${bia.at}, two`),
      ];
      const [low = "", high = ""] = sent.map((m) => m.id).toSorted();
      // As they lie on the disk, and read that way: the last comes first.
      for (const table of [
        "message_notices SET why = why WHERE message_id",
        "messages SET text = text WHERE id",
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- one after the other
        await sql.query(`UPDATE ${table} = $1`, [low]);
      }
      const name = `notices-order-${id}`;
      const device = new Pool({
        ...connection(alpha, "app"),
        application_name: name,
        options:
          "-c enable_indexscan=off -c enable_indexonlyscan=off -c enable_bitmapscan=off -c enable_hashjoin=off -c enable_mergejoin=off",
      });
      const other = await sql.connect();
      try {
        const lock =
          "SELECT 1 FROM message_notices WHERE person_id = $1 AND message_id = $2 FOR UPDATE";
        await other.query("BEGIN");
        await other.query(lock, [bia.id, low]);
        const reading = readThem(device, bia.id, [id, high, low]);
        await expect
          .poll(async () => {
            const { rowCount } = await sql.query(
              "SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'",
              [name]
            );
            return rowCount;
          })
          .toBe(1);
        // It waits for the first with nothing in hand.
        const free = await sql.query(`${lock} SKIP LOCKED`, [bia.id, high]);
        expect(free.rowCount).toBe(1);
        await other.query("COMMIT");
        await expect(reading).resolves.toBeTruthy();
        await expect(toRead(bia)).resolves.toStrictEqual([]);
      } finally {
        other.release(true);
        await device.end();
      }
    }
  );

  it("refuses what is no list of messages, and anyone without access", async () => {
    const ana = await newcomer();
    const wrong: unknown[] = [
      undefined,
      null,
      "x",
      [1],
      [""],
      ["a\0b"],
      ["x".repeat(129)],
      Array.from({ length: INBOX_NOTICES + 1 }, (_, i) => String(i)),
    ];
    const asked = [
      ...wrong.map((ids) => ({ ids })),
      ...["", "a\0b", "x".repeat(129), 1, null].map((threadId) => ({
        threadId,
      })),
      { ids: ["x"], threadId: "x" },
      undefined,
    ];
    await Promise.all(
      asked.map(async (what) => {
        await expect(readNotices(pool, ana.id, what, 1)).rejects.toMatchObject({
          code: "invalid",
        });
      })
    );
    await expect(
      readNotices(pool, "nobody", { ids: ["x"] }, 1)
    ).rejects.toMatchObject({
      code: "not-allowed",
    });
    await new PostgresAdministration(pool).suspendPerson(FIXTURE.owner, ana.id);
    await expect(
      readNotices(pool, ana.id, { ids: ["x"] }, 1)
    ).rejects.toMatchObject({ code: "not-allowed" });
  });

  it("reads a whole thread at once, more of it than the page lists too", async () => {
    const [ana, bia, caio] = [
      await newcomer(),
      await newcomer(),
      await newcomer(),
    ];
    const id = await room([ana, bia, caio]);
    const start = await say(ana, id, `${bia.at} ${caio.at}, start here`);
    const elsewhere = await say(ana, id, `${bia.at}, another`);
    await sql.query(
      `INSERT INTO messages (id, conversation_id, thread_id, author_kind, author_id, text, at) SELECT 'threaded-' || i, $1, $2, 'person', $3, 'n', $4::bigint + i FROM generate_series(1, $5::int) i`,
      [id, start.id, ana.id, Date.now(), INBOX_NOTICES + 5]
    );
    await sql.query(
      `INSERT INTO message_notices (person_id, message_id, why) SELECT $1, 'threaded-' || i, 'reply' FROM generate_series(1, $2::int) i`,
      [bia.id, INBOX_NOTICES + 5]
    );
    await expect(
      readNotices(pool, bia.id, { threadId: start.id }, 10)
    ).resolves.toBeTruthy();
    const left = await toRead(bia);
    expect(left.map((x) => x.id)).toStrictEqual([elsewhere.id]);
    await expect(toRead(caio)).resolves.toHaveLength(1);
    await expect(
      readNotices(pool, bia.id, { threadId: start.id }, 11)
    ).resolves.toBeFalsy();
  });

  it("is gone, words and all, with the conversation, and says nothing of what comes after", async () => {
    const [ana, bia] = [await newcomer(), await newcomer()];
    const id = await room([ana, bia]);
    const start = await say(ana, id, `${bia.at}, a secret`);
    await expect(toRead(bia)).resolves.toHaveLength(1);
    await chat.setChannelPeople(
      { id: FIXTURE.owner },
      { id, people: [ana.id] }
    );
    await quiet();
    await expect(toRead(bia)).resolves.toStrictEqual([]);
    await say(ana, id, `${bia.at}, another`, start.id);
    expect(told()).toStrictEqual([]);
    await expect(kept(bia)).resolves.toBe(1);
  });

  it("is gone too when the channel is no longer among the ones a person may see", async () => {
    const [ana, bia] = [await newcomer(), await newcomer()];
    const id = await room(null);
    await say(ana, id, `${bia.at}, a plan`);
    await expect(toRead(bia)).resolves.toHaveLength(1);
    await sql.query(
      `UPDATE people SET access = '{"mode":"picked","sectors":[],"agents":[],"channels":[]}' WHERE id = $1`,
      [bia.id]
    );
    await expect(toRead(bia)).resolves.toStrictEqual([]);
    await sql.query(`UPDATE people SET access = NULL WHERE id = $1`, [bia.id]);
    await expect(toRead(bia)).resolves.toHaveLength(1);
  });

  it("waits while the channel is set aside", async () => {
    const [ana, bia] = [await newcomer(), await newcomer()];
    const id = await room([ana, bia]);
    await say(ana, id, `${bia.at}, later`);
    await sql.query("UPDATE conversations SET archived = true WHERE id = $1", [
      id,
    ]);
    await expect(toRead(bia)).resolves.toStrictEqual([]);
    await sql.query("UPDATE conversations SET archived = false WHERE id = $1", [
      id,
    ]);
    await expect(toRead(bia)).resolves.toHaveLength(1);
  });

  it("never shows a channel message from before the team's history, except to the owner", async () => {
    const [ana, bia] = [await newcomer(), await newcomer()];
    const id = await room(null);
    const m = await say(ana, id, `${bia.at}, long ago`);
    await sql.query(
      "INSERT INTO message_notices (person_id, message_id, why) VALUES ($1, $2, $3)",
      [FIXTURE.owner, m.id, "reply"]
    );
    await sql.query("UPDATE messages SET at = 1 WHERE id = $1", [m.id]);
    await expect(toRead(bia)).resolves.toStrictEqual([]);
    await expect(toRead(owner)).resolves.toContainEqual(
      expect.objectContaining({ id: m.id })
    );
    // What is said now in a thread from then is the owner's too: no one else opens it.
    const reply = await say(owner, id, `${bia.at}, look`, m.id);
    await expect(kept(bia)).resolves.toBe(2);
    await expect(toRead(bia)).resolves.toStrictEqual([]);
    await sql.query("UPDATE messages SET at = $2 WHERE id = $1", [
      m.id,
      reply.at - 1,
    ]);
    await expect(said(bia)).resolves.toStrictEqual([
      `mention ${bia.at}, look`,
      `mention ${bia.at}, long ago`,
    ]);
  });

  it("shows the newest, up to a limit, with the first words of a long message", async () => {
    const [ana, bia] = [await newcomer(), await newcomer()];
    const id = await room([ana, bia]);
    await sql.query(
      `INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at) SELECT 'many-' || i, $1, 'person', $2, 'n ' || i, $3::bigint + i FROM generate_series(1, $4::int) i`,
      [id, ana.id, Date.now(), INBOX_NOTICES + 5]
    );
    await sql.query(
      `INSERT INTO message_notices (person_id, message_id, why) SELECT $1, 'many-' || i, 'mention' FROM generate_series(1, $2::int) i`,
      [bia.id, INBOX_NOTICES + 5]
    );
    const shown = await toRead(bia);
    expect(shown).toHaveLength(INBOX_NOTICES);
    expect([shown.at(0)?.text, shown.at(-1)?.text]).toStrictEqual([
      `n ${INBOX_NOTICES + 5}`,
      "n 6",
    ]);
    await expect(inbox(bia)).resolves.toHaveProperty("moreNotices", true);
    await readNotices(
      pool,
      bia.id,
      { ids: ["many-1", "many-2", "many-3", "many-4", "many-5"] },
      1
    );
    // As many as fit, and none left out.
    const whole = await inbox(bia);
    expect(whole.notices).toHaveLength(INBOX_NOTICES);
    expect(whole).not.toHaveProperty("moreNotices");
    await readNotices(pool, bia.id, { ids: shown.map((x) => x.id) }, 1);
    await expect(said(bia)).resolves.toStrictEqual([]);

    // Cut between two emoji, whichever half of one the limit falls on.
    const smiles = "😀".repeat(3000);
    await say(ana, id, `${bia.at}  ${smiles}`);
    await say(ana, id, `${bia.at}, ${smiles}`);
    const long = await toRead(bia);
    for (const { text } of long.slice(0, 2)) {
      expect(text).toMatch(/^@\w+,? (?:😀)+…$/u);
      expect(text.length).toBeGreaterThan(199);
      expect(text.length).toBeLessThan(202);
    }
    // More of it than was read to find its first words.
    await say(ana, id, `${bia.at}, look${" ".repeat(1000)}at this`);
    const [spaced] = await toRead(bia);
    expect(spaced?.text).toBe(`${bia.at}, look…`);
    // All of it was read, and it is still too long to show.
    await say(ana, id, `${bia.at}${"!".repeat(300)}`);
    const [loud] = await toRead(bia);
    expect(loud?.text).toMatch(/^@\w+!+…$/u);
    expect(loud?.text).toHaveLength(201);
  });

  it("leaves nothing when the message it belongs to does not stand, and goes with the person", async () => {
    const [ana, bia] = [await newcomer(), await newcomer()];
    const id = await room([ana, bia]);
    const failing = new PostgresChat(pool, {
      revocations: revocationsOf(alpha),
      agents: {
        service: () => "unavailable",
        sent: async () => {
          await Promise.resolve();
          throw new Error("simulated failure");
        },
        committed: () => {},
      },
    });
    await expect(
      failing.sendMessage(
        { id: ana.id },
        { conversationId: id, text: `${bia.at}, no` }
      )
    ).rejects.toThrow("simulated failure");
    await expect(toRead(bia)).resolves.toStrictEqual([]);

    await say(ana, id, `${bia.at}, yes`);
    const administration = new PostgresAdministration(pool);
    await administration.removePerson(FIXTURE.owner, bia.id);
    await administration.purgePerson(FIXTURE.owner, bia.id);
    await expect(kept(bia)).resolves.toBe(0);
  });

  it("a deleted message is nobody's to read any more, and what it alone made someone follow is over", async () => {
    const [ana, bia, caio] = [
      await newcomer(),
      await newcomer(),
      await newcomer(),
    ];
    const id = await room([ana, bia, caio]);
    const start = await say(ana, id, "a secret start");
    const call = await say(
      ana,
      id,
      `${bia.at}, ${caio.at}, a secret`,
      start.id
    );
    await say(caio, id, "seen", start.id);
    await chat.markRead({ id: caio.id }, { conversationId: id });
    await readNotices(pool, caio.id, { ids: [call.id] }, 10);
    await quiet();
    await edits.delete(ana.id, { messageId: call.id }, 20);
    await chat.idle();
    // Read or not, with everyone it called.
    await expect(said(bia)).resolves.toStrictEqual(["reply seen"]);
    await expect(kept(bia)).resolves.toBe(1);
    await expect(kept(caio)).resolves.toBe(0);
    // Every page of theirs hears of the message itself.
    const changed = heard.filter((d) => d.event.type === "message_changed");
    expect(changed.map((d) => d.to)).toStrictEqual(
      expect.arrayContaining([ana.id, bia.id, caio.id])
    );
    // Only Caio, who wrote there, follows it still.
    await say(ana, id, "next", start.id);
    await expect(said(bia)).resolves.toStrictEqual(["reply seen"]);
    await expect(said(caio)).resolves.toStrictEqual(["reply next"]);
    // The start of the thread goes, and the answers stay with their notices.
    await edits.delete(ana.id, { messageId: start.id }, 30);
    await expect(said(caio)).resolves.toStrictEqual(["reply next"]);
  });

  it("an edit changes the words of a notice, and neither makes nor undoes one", async () => {
    const [ana, bia, caio] = [
      await newcomer(),
      await newcomer(),
      await newcomer(),
    ];
    const id = await room([ana, bia, caio]);
    const start = await say(ana, id, `${bia.at}, before`);
    const read = await say(ana, id, `${bia.at}, read before`);
    await readNotices(pool, bia.id, { ids: [read.id] }, 10);
    await edits.edit(
      ana.id,
      { messageId: start.id, text: `${caio.at}, after` },
      20
    );
    await edits.edit(
      ana.id,
      { messageId: read.id, text: `${bia.at}, read after` },
      20
    );
    await chat.idle();
    await expect(said(bia)).resolves.toStrictEqual([
      `mention ${caio.at}, after`,
    ]);
    await expect(kept(caio)).resolves.toBe(0);
    // Whoever was called follows the thread, and whom the edit named does not.
    await say(ana, id, "next", start.id);
    await expect(said(bia)).resolves.toStrictEqual([
      "reply next",
      `mention ${caio.at}, after`,
    ]);
    await expect(said(caio)).resolves.toStrictEqual([]);
  });

  it("answers a signed-in page, and every page of the same person hears that something was read", async () => {
    const [ana, bia] = [await newcomer(), await newcomer()];
    const id = await room([ana, bia]);
    const people = new PostgresPeople(pool);
    const pages = new PostgresChatPages(pool, revocationsOf(alpha), {
      installation: { name: alpha.identity.name },
      log: () => {},
    });
    await pages.start();
    const http = createServer((req, res) => {
      const answerTo = async (): Promise<void> => {
        const [, key] = (req.headers.cookie ?? "").split("tucano=");
        const person = await people.authenticate(key);
        if (person) {
          pages.handle(req, res, new URL(req.url ?? "/", LOCAL), person);
        } else {
          res.writeHead(401).end();
        }
      };
      void answerTo();
    });
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    const at = http.address();
    if (at === null || typeof at === "string") {
      throw new Error("No port");
    }
    const opened: Page[] = [];
    const enter = async (who: Someone): Promise<Page> => {
      const device = await people.deviceKey(who.id, "test");
      const page = await openPage(`${LOCAL}:${at.port}`, {
        cookie: `tucano=${device?.key ?? ""}`,
      });
      opened.push(page);
      return page;
    };
    try {
      const [phone, desk, other] = [
        await enter(bia),
        await enter(bia),
        await enter(ana),
      ];
      const opening = await phone.call<Snapshot>("snapshot");
      expect(opening.postgres?.methods).toContain("readNotices");
      await other.call("sendMessage", {
        conversationId: id,
        text: `${bia.at}, on every device`,
      });
      await waitFor("the news", () => hints(phone) === 1 && hints(desk) === 1);
      await expect(said(bia)).resolves.toStrictEqual([
        `mention ${bia.at}, on every device`,
      ]);
      const listed = await desk.call<Inbox>("inbox");
      const ids = (listed.notices ?? []).map((x) => x.id);
      expect(ids).toHaveLength(1);

      await Promise.all(
        [undefined, "x", [1], [""]].map(async (wrong) => {
          const call = phone.call("readNotices", { ids: wrong });
          await expect(call).rejects.toBeInstanceOf(Error);
        })
      );
      // Ana can't read it for her.
      await other.call("readNotices", { ids });
      await expect(toRead(bia)).resolves.toHaveLength(1);
      // The database fails: the page hears an error, and nothing was read.
      await sql.query(
        "ALTER TABLE message_notices RENAME TO message_notices_away"
      );
      await expect(phone.call("readNotices", { ids })).rejects.toBeInstanceOf(
        Error
      );
      await sql.query(
        "ALTER TABLE message_notices_away RENAME TO message_notices"
      );
      await expect(toRead(bia)).resolves.toHaveLength(1);

      await phone.call("readNotices", { ids });
      await waitFor("the other page", () => hints(desk) === 2);
      await expect(desk.call("inbox")).resolves.not.toHaveProperty("notices");
      expect(hints(other)).toBe(0);
    } finally {
      for (const page of opened) {
        page.close();
      }
      await pages.stop();
      http.closeAllConnections();
      http.close();
      await once(http, "close");
    }
  }, 60_000);
});
