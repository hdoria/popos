// What a routine can look up by itself (docs/postgres-routines.md, "What its page says"), as the phone reads it: the
// Android app's own Link and list, against a real server. Real PostgreSQL in Docker: only with POSTGRES_PROOF=1.
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PostgresAdministration } from "../src/core/postgres/administration";
import { serveChannels } from "../src/server/postgres-channels";
import { PostgresChatPages } from "../src/server/postgres-chat";
import { MEMBER_DEFAULTS } from "../src/shared/administration";
import { L } from "../src/shared/lang";
import type { Agent, Person, Routine, RoutineInput } from "../src/shared/types";
import { phoneApp } from "./helpers/phone-app";
import type {
  PhoneApp,
  PhoneLink,
  PhoneSourcesShelf,
} from "./helpers/phone-app";
import { openPage, waitFor } from "./helpers/postgres-page";
import type { Page } from "./helpers/postgres-page";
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
import type { ProofInstallation } from "./helpers/postgres-proof";

const someone = (id: string, name: string, role: Person["role"]): Person => ({
  about: "",
  id,
  name,
  role,
});
const owner = someone(FIXTURE.owner, "Ana", "owner");
const member = someone(FIXTURE.member, "Bia", "member");
const outsider = someone("person-other", "Caio", "member");
const writer = someone("person-admin", "Davi", "admin");
const PEOPLE = new Map([owner, member, outsider, writer].map((p) => [p.id, p]));

const save = async (
  by: Page,
  agentId: string,
  conversationId: string,
  scope: NonNullable<RoutineInput["scope"]> = "me"
): Promise<Routine> =>
  await by.call<Routine>("saveRoutine", {
    routine: {
      agentId,
      conversationId,
      enabled: true,
      name: "Calls",
      prompt: "Sum up the open calls",
      schedule: { days: [1], time: "09:00" },
      scope,
    },
  });

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "what a routine can look up, on the phone",
  () => {
    let alpha: ProofInstallation;
    let app: PhoneApp;
    let boss: Page;
    let http: Server;
    let origin = "";
    let pages: PostgresChatPages;
    let pool: Pool;
    let root = "";
    let serial = 0;
    const closing: (() => void)[] = [];

    beforeAll(async () => {
      root = path.join(mkdtempSync(path.join(tmpdir(), "pg-phone-")), "proof");
      mkdirSync(root);
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("An installation is needed");
      }
      alpha = first;
      pool = await startInstallation(alpha);
      for (const p of [outsider, writer]) {
        // oxlint-disable-next-line no-await-in-loop -- one installation is shared: its steps go in order
        await pool.query(
          "INSERT INTO people (id, name, role, created_at) VALUES ($1, $2, $3, 1)",
          [p.id, p.name, p.role]
        );
      }
      pages = new PostgresChatPages(pool, revocationsOf(alpha), {
        installation: { name: "Pomar" },
        log: () => {},
      });
      serveChannels(pages, pool);
      await pages.start();
      // The server's sign-in, in short: whom the header names, or a phone's cookie.
      http = createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const who = PEOPLE.get(
          String(
            req.headers["x-person"] ??
              req.headers.cookie?.replace(/^tucano=/u, "")
          )
        );
        if (who === undefined || !pages.handles(url.pathname)) {
          res.writeHead(401).end();
          return;
        }
        pages.handle(req, res, url, who);
      });
      http.listen(0, "127.0.0.1");
      await once(http, "listening");
      // oxlint-disable-next-line no-unsafe-type-assertion -- it listens on a port, never on a pipe
      origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
      app = await phoneApp();
      boss = await page(owner);
    }, 300_000);

    afterAll(async () => {
      for (const close of closing) {
        close();
      }
      await pages?.stop();
      http?.closeAllConnections();
      http?.close();
      await pool?.end();
      if (existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      discardRevocations(defaultRevocations(root));
    }, 120_000);

    const page = async (who: Person): Promise<Page> => {
      const one = await openPage(origin, { "x-person": who.id });
      closing.push(one.close);
      return one;
    };
    const agentOf = async (wiki: "none" | "read"): Promise<Agent> => {
      serial += 1;
      return await boss.call<Agent>("createAgent", {
        handle: `keeper-${serial}`,
        name: `Keeper ${serial}`,
        wiki,
      });
    };
    // The routine open on this person's phone, read once. The news of the line goes to it, as the app's Store does.
    const opened = async (
      who: Person,
      routine: Routine
    ): Promise<{ link: PhoneLink; shelf: PhoneSourcesShelf }> => {
      const link = new app.Link(origin, who.id, null, undefined, app.fetchHttp);
      const shelf = new app.SourcesShelf(
        {
          request: link.call.bind(link),
          routines: [],
          serves: (name) => name === "routineSources",
        },
        app.Routine.decode(routine)
      );
      closing.push(
        link.incoming(({ event, kind }) => {
          if (kind === "event") {
            shelf.heard(event, null);
          }
        })
      );
      // The app only asks a server that says it answers.
      await expect(link.call("snapshot")).resolves.toMatchObject({
        // oxlint-disable-next-line no-unsafe-assignment -- a matcher
        postgres: { methods: expect.arrayContaining(["routineSources"]) },
      });
      await shelf.load();
      return { link, shelf };
    };

    it("reads the sources, or that there are none, and again when the server says that they changed", async () => {
      const mine = await page(member);
      const agent = await agentOf("read");
      const dm = await mine.call<string>("openDm", { agentId: agent.id });
      const { shelf } = await opened(member, await save(mine, agent.id, dm));
      expect(shelf).toMatchObject({
        failed: false,
        sources: { kinds: ["wiki"], review: false },
      });

      await boss.call("updateAgent", { id: agent.id, wiki: "none" });
      await waitFor(
        "the phone reads that it has none",
        () => shelf.sources?.kinds.length === 0
      );
      expect(shelf).toMatchObject({
        failed: false,
        sources: { kinds: [], review: false },
      });
    }, 90_000);

    it("reads that a routine waits for a review, the team's and a person's own", async () => {
      const agent = await agentOf("read");
      const mine = await page(member);
      const theirs = await page(writer);
      const room = await theirs.call<string>("createChannel", {
        agentIds: [agent.id],
        name: `calls-${serial}`,
        people: [member.id, owner.id],
      });
      const teams = await save(theirs, agent.id, room, "channel");
      const dm = await mine.call<string>("openDm", { agentId: agent.id });
      const own = await save(mine, agent.id, dm);
      const review = { failed: false, sources: { kinds: [], review: true } };

      await pool.query("UPDATE people SET role = 'member' WHERE id = $1", [
        writer.id,
      ]);
      const ofTeam = await opened(member, teams);
      expect(ofTeam.shelf).toMatchObject({ ...review, shared: true });

      const admin = new PostgresAdministration(pool);
      await admin.setMemberPermissions(owner.id, []);
      try {
        const ofOwn = await opened(member, own);
        expect(ofOwn.shelf).toMatchObject({ ...review, shared: false });
      } finally {
        await admin.setMemberPermissions(owner.id, [...MEMBER_DEFAULTS]);
      }
    }, 90_000);

    it("says to whoever can't see it the page's refusal, and never that it has none", async () => {
      const agent = await agentOf("none");
      const mine = await page(member);
      const dm = await mine.call<string>("openDm", { agentId: agent.id });
      const own = await save(mine, agent.id, dm);
      const { link, shelf } = await opened(outsider, own);
      expect(shelf).toMatchObject({ failed: true, sources: null });
      const refused = L("core.index.thatRoutineNoLongerExists");
      await expect(link.call("routineSources", { id: own.id })).rejects.toThrow(
        refused
      );
      const theirs = await page(outsider);
      await expect(
        theirs.call("routineSources", { id: own.id })
      ).rejects.toThrow(refused);
    }, 90_000);
  }
);
