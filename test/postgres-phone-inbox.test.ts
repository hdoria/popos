// A question an agent asked, in Today of the Android app: the app's own Store and line (mobile/android/src) against the
// real server and a real PostgreSQL. Dismissed there, it leaves although no read of the inbox comes after that, and one
// whose time is over leaves by itself. The AI service is the test's own: nothing reaches the network. Only with
// POSTGRES_PROOF=1.

import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import type { AgentService } from "../src/core/ai/service";
import { hashSecret } from "../src/core/people-rules";
import { PostgresPeople } from "../src/core/postgres/people";
import { PostgresChatPages } from "../src/server/postgres-chat";
import { phoneApp } from "./helpers/phone-app";
import type { PhoneApp, PhoneLink, PhoneStore } from "./helpers/phone-app";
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
const idOf = (value: unknown): string =>
  textOf(
    typeof value === "object" && value !== null
      ? Reflect.get(value, "id")
      : value
  );

// Each answer asks something of its own.
let asked = 0;
const service: AgentService = {
  model: "test",
  reply: async () =>
    await Promise.resolve({
      calls: [
        {
          arguments: JSON.stringify({
            choices: [],
            question: `Which one, ${(asked += 1)}?`,
          }),
          name: "ask_question",
        },
      ],
      continuation: { callIds: [`call_${asked}`], items: [] },
      cut: false,
      ok: true,
      text: "",
      tokens: 1,
    }),
};

const waiting = (store: PhoneStore): string[] => store.asked.map((q) => q.id);

/** From here on no read of the inbox is answered. Returns how many were tried. */
const withoutInbox = (): (() => number) => {
  const real = globalThis.fetch;
  let tries = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (to, init) => {
    const body = init?.body;
    const sent =
      body instanceof Uint8Array ? Buffer.from(body).toString() : body;
    if (typeof sent === "string" && sent.includes('"method":"inbox"')) {
      tries += 1;
      return new Response(null, { status: 503 });
    }
    return await real(to, init);
  });
  return () => tries;
};

describe.skipIf(!PROOF)("what waits on a person, on their phone", () => {
  let root = "";
  let sql: Pool;
  let pool: Pool;
  let installation: ProofInstallation;
  let pages: PostgresChatPages;
  let phone: PhoneApp;
  let link: PhoneLink;
  let quiet = nothing;
  let origin = "";
  const key = `p_${randomBytes(32).toString("base64url")}`;
  const served: { http: Server; pages: PostgresChatPages }[] = [];
  const phones: PhoneStore[] = [];

  const serve = async (): Promise<{
    origin: string;
    pages: PostgresChatPages;
  }> => {
    const people = new PostgresPeople(pool);
    const made = new PostgresChatPages(pool, revocationsOf(installation), {
      agents: { service },
      installation: { name: "Pomar" },
      log: nothing,
    });
    await made.start();
    const http = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const cookie = /tucano=(?<key>[^;]+)/u.exec(req.headers.cookie ?? "")
        ?.groups?.key;
      void (async () => {
        const person = await people.authenticate(cookie);
        if (person === undefined || !made.handles(url.pathname)) {
          res.writeHead(401).end();
          return;
        }
        made.handle(req, res, url, person);
      })();
    });
    served.push({ http, pages: made });
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    const address = http.address();
    if (address === null || typeof address === "string") {
      throw new Error("The server has no port");
    }
    return { origin: `http://127.0.0.1:${address.port}`, pages: made };
  };

  /** The app opened on one more phone of the owner's. */
  const open = async (): Promise<PhoneStore> => {
    const store = new phone.Store({ id: randomUUID(), origin, pin: null }, key);
    phones.push(store);
    store.start();
    await vi.waitFor(() => {
      expect(store.phase).toBe("live");
    }, SOON);
    return store;
  };

  beforeAll(async () => {
    phone = await phoneApp();
    root = path.join(mkdtempSync(path.join(tmpdir(), "pg-phone-")), "proof");
    mkdirSync(root);
    await prepareProof(root);
    const [alpha] = loadProof(root);
    if (alpha === undefined) {
      throw new Error("No installation was prepared");
    }
    installation = alpha;
    sql = new Pool(connection(alpha, "admin"));
    sql.on("error", nothing);
    pool = await startInstallation(alpha);
    ({ origin, pages } = await serve());
    await sql.query(
      "INSERT INTO person_keys (hash, person_id, label, created_at) VALUES ($1, $2, 'phone', $3)",
      [hashSecret(key), FIXTURE.owner, Date.now()]
    );
    link = new phone.Link(origin, key, null, undefined, phone.fetchHttp);
    quiet = link.incoming(nothing);
  }, 300_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    quiet();
    link?.stop();
    for (const store of phones) {
      store.stop();
    }
    for (const { http, pages: made } of served) {
      // oxlint-disable-next-line no-await-in-loop
      await made.stop();
      http.closeAllConnections();
      http.close();
    }
    await pool?.end();
    await sql?.end();
    if (root !== "" && existsSync(path.join(root, "proof.json"))) {
      await cleanProof(root);
    }
    if (root !== "") {
      discardRevocations(defaultRevocations(root));
    }
  }, 120_000);

  /** An agent asks the person something in their DM. Returns the message that asks it. */
  const question = async (): Promise<string> => {
    const name = `desk-${(asked += 1)}`;
    const agent = await link.call("createAgent", { handle: name, name });
    const dm = textOf(await link.call("openDm", { agentId: idOf(agent) }));
    await link.call("sendMessage", { conversationId: dm, text: "Please" });
    await pages.replies.idle();
    await pages.chat.idle();
    const { rows } = await sql.query<{ message_id: string }>(
      "SELECT message_id FROM agent_questions WHERE conversation_id = $1 AND status = 'open'",
      [dm]
    );
    return textOf(rows[0]?.message_id);
  };

  it("takes a question out as it is dismissed, with every read after that failing", async () => {
    const id = await question();
    const other = await question();
    const store = await open();
    expect(waiting(store).toSorted()).toStrictEqual([id, other].toSorted());
    const tries = withoutInbox();
    const chosen = store.asked.find((q) => q.id === id);
    if (chosen === undefined) {
      throw new Error("Nothing waits");
    }
    await store.dismissQuestion(chosen);
    expect(waiting(store)).toStrictEqual([other]);
    // Tried again by itself, and nothing brings the question back.
    await vi.waitFor(() => {
      expect(tries()).toBeGreaterThan(1);
    }, SOON);
    expect(waiting(store)).toStrictEqual([other]);
    vi.restoreAllMocks();
    await expect(link.call("inbox")).resolves.toMatchObject({
      questions: [{ id: other }],
    });
    store.stop();
  }, 60_000);

  it("lets a question go when its time is over, with no news of it", async () => {
    const id = await question();
    const later = await question();
    const end = Date.now() + 3000;
    await sql.query(
      "UPDATE agent_questions SET expires_at = $1 WHERE message_id = $2",
      [end, id]
    );
    const store = await open();
    withoutInbox();
    expect(waiting(store)).toStrictEqual(expect.arrayContaining([id, later]));
    await vi.waitFor(() => {
      expect(waiting(store)).not.toContain(id);
    }, SOON);
    const late = Date.now() - end;
    expect(late).toBeGreaterThan(-50);
    expect(late).toBeLessThan(1000);
    expect(waiting(store)).toContain(later);
  }, 60_000);
});
