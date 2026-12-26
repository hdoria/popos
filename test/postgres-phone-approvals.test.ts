// The phone's own line (mobile/android/src/core/Link.ts, not one invented for a test) against the real server and a real
// PostgreSQL: what an agent proposes is read, approved, refused and changed through it. The line leaves out empty
// parameters, so a method called with none reaches the server without any: those the approvals need are called here
// that way. The AI service is the test's own: nothing reaches the network. Only with POSTGRES_PROOF=1.

import { randomBytes } from "node:crypto";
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

// What this uses of the phone's core. It is loaded as it runs, because the app is checked by rules of its own.
interface Line {
  call: (method: string, params?: object) => Promise<unknown>;
  incoming: (hear: () => void) => () => void;
  stop: () => void;
}
interface Proposal {
  decidable: boolean;
  id: string;
}
interface Phone {
  AgentReply: { list: (json: unknown) => { proposal: Proposal | null }[] };
  Link: {
    Failure: { Refused: new (why: string) => Error };
    OPENING: number;
    new (
      origin: string,
      token: string,
      pin: null,
      opening: number,
      http: unknown
    ): Line;
  };
  fetchHttp: unknown;
}
const phone = await vi.importActual<Phone>("../mobile/android/src/core/index");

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

// Each answer proposes the same channel.
let asked = 0;
const service: AgentService = {
  model: "test",
  reply: async () =>
    await Promise.resolve({
      calls: [
        {
          arguments: JSON.stringify({ name: "launch", topic: "All of it" }),
          name: "create_channel",
        },
      ],
      continuation: { callIds: [`call_${(asked += 1)}`], items: [] },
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
  let pages: PostgresChatPages;
  let http: Server;
  let link: Line;
  let quiet = nothing;

  beforeAll(async () => {
    root = path.join(mkdtempSync(path.join(tmpdir(), "pg-phone-")), "proof");
    mkdirSync(root);
    await prepareProof(root);
    const [alpha] = loadProof(root);
    if (alpha === undefined) {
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
    link = new phone.Link(
      `http://127.0.0.1:${address.port}`,
      key,
      null,
      phone.Link.OPENING,
      phone.fetchHttp
    );
    quiet = link.incoming(nothing);
  }, 300_000);

  afterAll(async () => {
    quiet();
    link?.stop();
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

  const proposalIn = async (conversationId: string): Promise<Proposal> => {
    const replies = phone.AgentReply.list(
      await link.call("agentReplies", { conversationId })
    );
    const proposal = replies.at(-1)?.proposal;
    if (!proposal) {
      throw new Error("Nothing was proposed");
    }
    return proposal;
  };

  const propose = async (): Promise<{ dm: string; id: string }> => {
    const name = `desk-${(asked += 1)}`;
    const agent = await link.call("createAgent", { handle: name, name });
    const dm = textOf(await link.call("openDm", { agentId: idOf(agent) }));
    await link.call("sendMessage", { conversationId: dm, text: "Please" });
    await pages.replies.idle();
    await pages.chat.idle();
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
});
