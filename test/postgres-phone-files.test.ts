// A file sent to an agent from the Android app: its own Store and Link against the real server and a real PostgreSQL.
// The agent gets the file only when the person says so on that message, a send asked again is written once, and what
// the server refuses stays on the phone with the reason. The iPhone's Store sends the same. The AI service is the
// test's own, behind the server's client: nothing reaches the network. Only with POSTGRES_PROOF=1.
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { hashSecret } from "../src/core/people-rules";
import { openAiService } from "../src/core/postgres/openai-responses";
import { PostgresPeople } from "../src/core/postgres/people";
import { PostgresChatPages } from "../src/server/postgres-chat";
import { L } from "../src/shared/lang";
import { phoneApp } from "./helpers/phone-app";
import type { PhoneFile, PhoneMedia, PhoneStore } from "./helpers/phone-app";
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
const SOON = { interval: 50, timeout: 20_000 };

const nothing = (): void => {
  // Nobody is told.
};
const textOf = (value: unknown): string => {
  if (typeof value !== "string") {
    throw new TypeError("The server answered something else");
  }
  return value;
};
const fileOf = (name: string, mime: string, bytes: Buffer): PhoneFile => ({
  data: bytes.toString("base64"),
  mime,
  name,
  size: bytes.length,
});
const pdf = (words: string): PhoneMedia => ({
  docs: [
    fileOf("invoice.pdf", "application/pdf", Buffer.from(`%PDF-1.4 ${words}`)),
  ],
  images: [],
});
const picture = (last: number): PhoneFile =>
  fileOf(
    "photo.jpg",
    "image/jpeg",
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, last])
  );

/** Every request that would have gone to the AI service. */
const asked: string[] = [];
const service = openAiService(
  { TUCANO_OPENAI_API_KEY: "sk-test-not-a-real-key-0000" },
  async (_url, init) => {
    asked.push(init.body);
    return await Promise.resolve({
      json: async () =>
        await Promise.resolve({
          output: [
            {
              content: [{ text: "seen", type: "output_text" }],
              type: "message",
            },
          ],
          status: "completed",
        }),
      status: 200,
    });
  }
);

describe.skipIf(!PROOF)("a file for the agent, from a phone", () => {
  let root = "";
  let sql: Pool;
  let pool: Pool;
  let pages: PostgresChatPages;
  let http: Server;
  let store: PhoneStore;
  let agentId = "";
  let dm = "";

  beforeAll(async () => {
    const phone = await phoneApp();
    root = path.join(mkdtempSync(path.join(tmpdir(), "pg-phone-")), "proof");
    mkdirSync(root);
    await prepareProof(root);
    const [alpha] = loadProof(root);
    if (alpha === undefined || !service) {
      throw new Error("No installation was prepared");
    }
    sql = new Pool(connection(alpha, "admin"));
    sql.on("error", nothing);
    pool = await startInstallation(alpha);
    const people = new PostgresPeople(pool);
    pages = new PostgresChatPages(pool, revocationsOf(alpha), {
      agents: { service },
      installation: { name: "Pomar" },
      log: nothing,
    });
    await pages.start();
    http = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const key = /tucano=(?<key>[^;]+)/u.exec(req.headers.cookie ?? "")?.groups
        ?.key;
      void (async () => {
        const person = await people.authenticate(key);
        if (person === undefined || !pages.handles(url.pathname)) {
          res.writeHead(401).end();
          return;
        }
        pages.handle(req, res, url, person);
      })();
    });
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    const key = `p_${randomBytes(32).toString("base64url")}`;
    await sql.query(
      "INSERT INTO person_keys (hash, person_id, label, created_at) VALUES ($1, $2, 'phone', $3)",
      [hashSecret(key), FIXTURE.owner, Date.now()]
    );
    const address = http.address();
    if (address === null || typeof address === "string") {
      throw new Error("The server has no port");
    }
    store = new phone.Store(
      {
        id: randomUUID(),
        origin: `http://127.0.0.1:${address.port}`,
        pin: null,
      },
      key
    );
    store.start();
    await vi.waitUntil(() => store.phase === "live", SOON);
    const agent = await store.request("createAgent", {
      handle: "reader",
      name: "Reader",
    });
    agentId = textOf(
      typeof agent === "object" && agent !== null
        ? Reflect.get(agent, "id")
        : agent
    );
    dm = textOf(await store.request("openDm", { agentId }));
  }, 300_000);

  afterAll(async () => {
    store?.stop();
    await pages?.stop();
    http?.closeAllConnections();
    http?.close();
    await pool?.end();
    await sql?.end();
    if (root !== "" && existsSync(path.join(root, "proof.json"))) {
      await cleanProof(root);
    }
    if (root !== "") {
      discardRevocations(defaultRevocations(root));
    }
  }, 120_000);

  /** What the option above the field gives, once ticked. */
  const ticked = async (
    text: string,
    conversationId: string,
    media: PhoneMedia
  ) =>
    await vi.waitFor(() => {
      const offer = store.fileOffer(text, conversationId, [
        ...media.images,
        ...media.docs,
      ]);
      if (!offer?.leave) {
        throw new Error("The app doesn't offer to send the files");
      }
      return offer.leave;
    }, SOON);

  const settled = async (): Promise<void> => {
    await vi.waitFor(() => {
      expect(store.offline.pending).toStrictEqual([]);
    }, SOON);
    await pages.replies.idle();
    await pages.chat.idle();
  };

  const written = async (text: string): Promise<number> => {
    const { rows } = await sql.query<{ n: string }>(
      "SELECT count(*) AS n FROM messages WHERE text = $1",
      [text]
    );
    return Number(rows[0]?.n);
  };

  it("reaches the agent when the person says so, and only with that message", async () => {
    const media = pdf("with leave");
    const [doc] = media.docs;
    const text = "What does it say?";
    const leave = await ticked(text, dm, media);
    expect(leave).toStrictEqual({ any: false, to: [agentId] });
    expect(store.enqueue(dm, null, text, media, leave)).toBeTruthy();
    const [item] = store.offline.pending;
    await settled();
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain(doc?.data);

    // The answer lost, the same send goes again: the server has it.
    if (item === undefined) {
      throw new Error("Nothing was queued");
    }
    item.state = "failed";
    store.offline.pending.push(item);
    store.retryPending(item);
    await settled();
    await expect(written(text)).resolves.toBe(1);
    expect(asked).toHaveLength(1);

    store.enqueue(dm, null, "Thanks", { docs: [], images: [] }, null);
    await settled();
    expect(asked).toHaveLength(2);
    expect(asked[1]).not.toContain(doc?.data);
    expect(store.problem).toBeNull();
  }, 60_000);

  it("reaches the agent named in a channel", async () => {
    const media = pdf("in a channel");
    const text = "@reader what does it say?";
    const before = asked.length;
    const leave = await ticked(text, FIXTURE.general, media);
    store.enqueue(FIXTURE.general, null, text, media, leave);
    await settled();
    expect(asked).toHaveLength(before + 1);
    expect(asked.at(-1)).toContain(media.docs[0]?.data);
  }, 60_000);

  it("stays in the chat when the person doesn't", async () => {
    const media = pdf("without leave");
    const before = asked.length;
    store.enqueue(dm, null, "For the record", media, null);
    await settled();
    await expect(written("For the record")).resolves.toBe(1);
    expect(asked).toHaveLength(before + 1);
    expect(asked.at(-1)).toContain("For the record");
    expect(asked.at(-1)).not.toContain(media.docs[0]?.data);
  }, 60_000);

  it("is kept on the phone, with the reason, when the server refuses it", async () => {
    const images = [1, 2, 3, 4].map(picture);
    const text = "Compare the four";
    const before = asked.length;
    // The app doesn't offer it: one that did would hear the server's no.
    expect(store.fileOffer(text, dm, images)).toMatchObject({ leave: null });
    store.enqueue(
      dm,
      null,
      text,
      { docs: [], images },
      { any: false, to: [agentId] }
    );
    await vi.waitFor(() => {
      expect(store.offline.pending).toMatchObject([
        { images, state: "failed", text },
      ]);
    }, SOON);
    expect(store.problem).toContain(
      L("core.postgresAgentFiles.tooMany", { max: 3 })
    );
    await expect(written(text)).resolves.toBe(0);
    expect(asked).toHaveLength(before);
  }, 60_000);
});
