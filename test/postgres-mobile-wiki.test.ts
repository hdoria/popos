// Deleting a wiki page, or going back to one of its versions, from the Android app: its own WikiDesk and Link against
// the real server and a real PostgreSQL. A page someone changed after this person opened it stays as it is until they
// choose, and an answer that was lost is not taken for a change of someone else. The iPhone's desk goes by the same
// rule (WikiDesk.swift). Only with POSTGRES_PROOF=1.
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { hashSecret } from "../src/core/people-rules";
import { PostgresPeople } from "../src/core/postgres/people";
import { PostgresChatPages } from "../src/server/postgres-chat";
import { serveWiki } from "../src/server/postgres-wiki";
import { phoneApp } from "./helpers/phone-app";
import type {
  PhoneApp,
  PhoneLink,
  PhoneWikiDesk,
  PhoneWikiPage,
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

const PROOF = process.env.POSTGRES_PROOF === "1";

const nothing = (): void => {
  // Nobody is told.
};

/** A person's phone: their line with the server, and what they do to a page through it. */
interface Phone {
  desk: PhoneWikiDesk;
  link: PhoneLink;
  /** The server does what this method asks next, and the phone never hears of it. */
  lose: (method: string) => void;
}

describe.skipIf(!PROOF)("a wiki page, from a phone", () => {
  let root = "";
  let sql: Pool;
  let pool: Pool;
  let pages: PostgresChatPages;
  let http: Server;
  let app: PhoneApp;
  let ana: Phone;
  let bia: Phone;

  const phoneOf = async (personId: string, origin: string): Promise<Phone> => {
    const key = `p_${randomBytes(32).toString("base64url")}`;
    await sql.query(
      "INSERT INTO person_keys (hash, person_id, label, created_at) VALUES ($1, $2, 'phone', $3)",
      [hashSecret(key), personId, Date.now()]
    );
    const link = new app.Link(origin, key, null, undefined, app.fetchHttp);
    link.incoming(nothing);
    let lost = "";
    const desk = new app.WikiDesk({
      request: async (method, params, as) => {
        const answer = await link.call(method, params, as);
        if (method === lost) {
          lost = "";
          throw new Error("no answer");
        }
        return answer;
      },
    });
    return {
      desk,
      link,
      lose: (method) => {
        lost = method;
      },
    };
  };

  /** Someone writes the page whole, whatever it was. The server ends its text with a line break. */
  const write = async (
    { link }: Phone,
    title: string,
    body: string
  ): Promise<void> => {
    await link.call("wikiSave", { body, title });
  };

  const opened = async (
    { desk }: Phone,
    title: string
  ): Promise<PhoneWikiPage> => {
    const { page } = await desk.history(title);
    if (page === null) {
      throw new Error(`There is no page called ${title}`);
    }
    return page;
  };

  const bodyOf = async (title: string): Promise<string | undefined> => {
    const { rows } = await sql.query<{ body: string }>(
      "SELECT body FROM wiki_pages WHERE title = $1",
      [title]
    );
    return rows[0]?.body;
  };

  beforeAll(async () => {
    app = await phoneApp();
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
      installation: { name: "Pomar" },
      log: nothing,
    });
    serveWiki(pages, pool);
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
    const address = http.address();
    if (address === null || typeof address === "string") {
      throw new Error("The server has no port");
    }
    const origin = `http://127.0.0.1:${address.port}`;
    ana = await phoneOf(FIXTURE.owner, origin);
    bia = await phoneOf(FIXTURE.member, origin);
  }, 300_000);

  afterAll(async () => {
    ana?.link.stop();
    bia?.link.stop();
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

  it("is deleted over what someone else wrote only once the person chooses to", async () => {
    await write(ana, "Hours", "Open at 9\n");
    const seen = await opened(ana, "Hours");
    await write(bia, "Hours", "Open at 10\n");

    const end = await ana.desk.remove(seen);
    expect(end).toMatchObject({ now: { body: "Open at 10\n" } });
    await expect(bodyOf("Hours")).resolves.toBe("Open at 10\n");

    // Told, they delete it as it is now.
    await expect(ana.desk.remove(await opened(ana, "Hours"))).resolves.toBe(
      "done"
    );
    await expect(bodyOf("Hours")).resolves.toBeUndefined();
  }, 60_000);

  it("goes back to a version over what someone else wrote only once the person chooses to", async () => {
    await write(ana, "Prices", "Ten\n");
    await write(ana, "Prices", "Eleven\n");
    const { page, versions } = await ana.desk.history("Prices");
    const first = versions.find(({ after }) => after === "Ten\n");
    if (first === undefined) {
      throw new Error("The history has no first version");
    }
    await write(bia, "Prices", "Twelve\n");

    await expect(
      ana.desk.restore("Prices", first, page)
    ).resolves.toMatchObject({ now: { body: "Twelve\n" } });
    await expect(bodyOf("Prices")).resolves.toBe("Twelve\n");

    // Deleted meanwhile, it is not made again without asking either.
    const twelve = await opened(ana, "Prices");
    await expect(bia.desk.remove(await opened(bia, "Prices"))).resolves.toBe(
      "done"
    );
    await expect(
      ana.desk.restore("Prices", first, twelve)
    ).resolves.toMatchObject({ now: null });
    await expect(bodyOf("Prices")).resolves.toBeUndefined();
    await expect(ana.desk.restore("Prices", first, null)).resolves.toBe("done");
    await expect(bodyOf("Prices")).resolves.toBe("Ten\n");
  }, 60_000);

  it("whose change went through with its answer lost is not said to be someone else's", async () => {
    await write(ana, "Address", "Main street\n");
    await write(ana, "Address", "Second street\n");
    const { page, versions } = await ana.desk.history("Address");
    const first = versions.find(({ after }) => after === "Main street\n");
    if (first === undefined) {
      throw new Error("The history has no first version");
    }
    ana.lose("wikiRestore");
    await expect(ana.desk.restore("Address", first, page)).resolves.toBe(
      "done"
    );
    await expect(bodyOf("Address")).resolves.toBe("Main street\n");

    ana.lose("wikiRemove");
    await expect(ana.desk.remove(await opened(ana, "Address"))).resolves.toBe(
      "done"
    );
    await expect(bodyOf("Address")).resolves.toBeUndefined();
  }, 60_000);
});
