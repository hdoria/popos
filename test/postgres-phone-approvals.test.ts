// The phone's own line (mobile/android/src/core/Link.ts, not one invented for a test) against the real server and a real
// PostgreSQL: what an agent proposes is read, approved, refused and changed through it. The line leaves out empty
// parameters, so a method called with none reaches the server without any: those the approvals need are called here
// that way. The app's own Store then decides several of one conversation, and keeps a message in the wiki. The AI
// service is the test's own: nothing reaches the network. Only with POSTGRES_PROOF=1.

import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { AgentService } from "../src/core/ai/service";
import { hashSecret } from "../src/core/people-rules";
import { PostgresPeople } from "../src/core/postgres/people";
import { PostgresChatPages } from "../src/server/postgres-chat";
import { serveWikiMessages } from "../src/server/postgres-wiki-messages";
import { phoneApp } from "./helpers/phone-app";
import type {
  PhoneApp,
  PhoneLink,
  PhoneMessage,
  PhoneProposal,
  PhoneStore,
} from "./helpers/phone-app";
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

// Each answer proposes a channel of its own.
let asked = 0;
const service: AgentService = {
  model: "test",
  reply: async () =>
    await Promise.resolve({
      calls: [
        {
          arguments: JSON.stringify({
            name: `launch-${(asked += 1)}`,
            topic: "All of it",
          }),
          name: "create_channel",
        },
      ],
      continuation: { callIds: [`call_${asked}`], items: [] },
      cut: false,
      ok: true,
      text: "",
      tokens: 1,
    }),
};

describe.skipIf(!PROOF)("approvals over the phone's own line", () => {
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

  /** The server on one more port, with an AI service or without one. */
  const serve = async (
    agents: AgentService | null
  ): Promise<{ origin: string; pages: PostgresChatPages }> => {
    const people = new PostgresPeople(pool);
    const made = new PostgresChatPages(pool, revocationsOf(installation), {
      ...(agents === null ? {} : { agents: { service: agents } }),
      installation: { name: "Pomar" },
      log: nothing,
    });
    serveWikiMessages(made, pool);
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
  const open = async (at: string): Promise<PhoneStore> => {
    const store = new phone.Store(
      { id: randomUUID(), origin: at, pin: null },
      key
    );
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
    ({ origin, pages } = await serve(service));
    await sql.query(
      "INSERT INTO person_keys (hash, person_id, label, created_at) VALUES ($1, $2, 'phone', $3)",
      [hashSecret(key), FIXTURE.owner, Date.now()]
    );
    link = new phone.Link(origin, key, null, undefined, phone.fetchHttp);
    quiet = link.incoming(nothing);
  }, 300_000);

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

  const proposalIn = async (conversationId: string): Promise<PhoneProposal> => {
    const replies = phone.AgentReply.list(
      await link.call("agentReplies", { conversationId })
    );
    const proposal = replies.at(-1)?.proposal;
    if (!proposal) {
      throw new Error("Nothing was proposed");
    }
    return proposal;
  };

  const ask = async (dm: string): Promise<void> => {
    await link.call("sendMessage", { conversationId: dm, text: "Please" });
    await pages.replies.idle();
    await pages.chat.idle();
  };

  /** Sends a message, and returns its id. */
  const say = async (conversationId: string): Promise<string> => {
    await link.call("sendMessage", { conversationId, text: "Open at nine" });
    const { rows } = await sql.query<{ id: string }>(
      "SELECT id FROM messages WHERE conversation_id = $1 AND text = 'Open at nine'",
      [conversationId]
    );
    return textOf(rows[0]?.id);
  };

  const propose = async (): Promise<{ dm: string; id: string }> => {
    const name = `desk-${(asked += 1)}`;
    const agent = await link.call("createAgent", { handle: name, name });
    const dm = textOf(await link.call("openDm", { agentId: idOf(agent) }));
    await ask(dm);
    const proposal = await proposalIn(dm);
    expect(proposal.decidable).toBeTruthy();
    return { dm, id: proposal.id };
  };

  it("answers the calls that carry no parameters", async () => {
    await expect(link.call("snapshot")).resolves.toMatchObject({
      you: FIXTURE.owner,
    });
    await expect(link.call("inbox")).resolves.toMatchObject({ approvals: [] });
    await expect(link.call("inbox", {})).resolves.toMatchObject({
      approvals: [],
    });
  });

  it("refuses a proposal, and says so to one who approves it later", async () => {
    const { dm, id } = await propose();
    await link.call("decideApproval", { decision: "refused", id });
    await expect(proposalIn(dm)).resolves.toMatchObject({ status: "refused" });
    await expect(
      link.call("decideApproval", { decision: "approved", id })
    ).rejects.toBeInstanceOf(phone.Link.Failure.Refused);
  });

  it("approves a proposal with the words of whoever asked", async () => {
    const { dm, id } = await propose();
    await link.call("decideApproval", {
      decision: "approved",
      id,
      texts: { name: "summer" },
    });
    await expect(proposalIn(dm)).resolves.toMatchObject({
      edited: true,
      status: "done",
      what: { name: "summer", tool: "create_channel" },
    });
  });

  it("refuses a decision that names nothing, without ending the line", async () => {
    await expect(link.call("decideApproval", {})).rejects.toBeInstanceOf(
      phone.Link.Failure.Refused
    );
    await expect(link.call("inbox")).resolves.toMatchObject({ questions: [] });
  });

  it("decides several of one conversation, in a row and at once, and says how each ended", async () => {
    const { dm } = await propose();
    for (let more = 0; more < 7; more += 1) {
      // One at a time: each asks for an answer of its own.
      // oxlint-disable-next-line no-await-in-loop
      await ask(dm);
    }
    const store = await open(origin);
    await vi.waitFor(() => {
      expect(store.proposals(dm)).toHaveLength(8);
    }, SOON);
    const [first, second, ...rest] = store.proposals(dm);
    if (first === undefined || second === undefined) {
      throw new Error("Nothing waits");
    }

    await expect(store.decideProposal(first, false)).resolves.toMatchObject({
      status: "refused",
    });
    await expect(store.decideProposal(second, true)).resolves.toMatchObject({
      status: "done",
    });
    const ended = await Promise.all(
      rest.map(async (reply, i) => {
        await new Promise((resolve) => {
          setTimeout(resolve, i * 7);
        });
        return await store.decideProposal(reply, i % 2 === 0);
      })
    );
    expect(
      ended.map((end) =>
        typeof end === "object" && end !== null ? end.status : end
      )
    ).toStrictEqual(["done", "refused", "done", "refused", "done", "refused"]);
    expect(store.proposals(dm)).toStrictEqual([]);
    expect([store.notice, store.problem]).toStrictEqual([null, null]);
  }, 60_000);

  it("decides one older than the messages that came down, with the AI service out", async () => {
    const { dm, id } = await propose();
    await sql.query(
      `INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at)
       SELECT 'later-' || n, $1, 'person', $2, 'Later ' || n, $3::bigint + n FROM generate_series(1, 150) n`,
      [dm, FIXTURE.owner, Date.now()]
    );
    const without = await serve(null);
    const store = await open(without.origin);
    await vi.waitFor(() => {
      expect(store.proposals().map((r) => r.proposal?.id)).toContain(id);
    }, SOON);
    const [reply] = store.proposals(dm);
    if (reply === undefined) {
      throw new Error("Nothing waits");
    }
    await expect(store.decideProposal(reply, false)).resolves.toMatchObject({
      status: "refused",
    });
    await expect(proposalIn(dm)).resolves.toMatchObject({ status: "refused" });
  }, 60_000);

  it("keeps a message of an open channel in the wiki, and offers it nowhere the server refuses", async () => {
    const { dm } = await propose();
    const ids = {
      closed: await say(FIXTURE.closed),
      dm: await say(dm),
      open: await say(FIXTURE.general),
    };
    const store = await open(origin);
    const message = (id: string): PhoneMessage => {
      const found = store.messageById(id);
      if (found === null) {
        throw new Error("The phone has no such message");
      }
      return found;
    };

    for (const id of [ids.dm, ids.closed]) {
      expect(store.keepsInWiki(message(id))).toBeFalsy();
      // oxlint-disable-next-line no-await-in-loop
      await expect(store.keepInWiki(message(id))).rejects.toMatchObject({
        offline: false,
      });
    }
    expect(store.notice).toBeNull();

    expect(store.keepsInWiki(message(ids.open))).toBeTruthy();
    // Two quick taps keep it once.
    await expect(
      Promise.all([
        store.keepInWiki(message(ids.open)),
        store.keepInWiki(message(ids.open)),
      ])
    ).resolves.toStrictEqual([true, false]);
    expect(store.notice).toBe("Mensagem guardada na wiki");
    const { rows } = await sql.query<{ kept: string }>(
      "SELECT count(*) AS kept FROM wiki_sources"
    );
    expect(rows).toStrictEqual([{ kept: "1" }]);
  }, 60_000);
});
