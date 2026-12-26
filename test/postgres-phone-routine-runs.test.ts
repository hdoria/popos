// A routine's run on the phone (docs/postgres-routines.md, "A run with nothing new" and "Changed while it runs"): the
// Android app's own Store and Link, against a real server. Real PostgreSQL in Docker: only with POSTGRES_PROOF=1. On a
// Mac, also the iPhone app's core, by a test of its own (LiveTests.swift).
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { AgentService, ReplyOutcome } from "../src/core/ai/service";
import { serveChannels } from "../src/server/postgres-channels";
import { PostgresChatPages } from "../src/server/postgres-chat";
import type { Agent, Person, Routine, RoutineInput } from "../src/shared/types";
import { latch } from "./helpers/latch";
import { phoneApp } from "./helpers/phone-app";
import type { PhoneApp, PhoneStore } from "./helpers/phone-app";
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

const owner: Person = {
  about: "",
  id: FIXTURE.owner,
  name: "Ana",
  role: "owner",
};
// What signs their phones in, of the shape that the apps take.
const KEY = "key-of-the-owners-phone";
const cut: ReplyOutcome = {
  cut: true,
  ok: true,
  text: "Seven calls",
  tokens: 1,
};
type Step = () => Promise<ReplyOutcome> | ReplyOutcome;
const fails: Step = () => ({ ok: false, reason: "unavailable" });
const isCut: Step = () => cut;
const says =
  (text: string): Step =>
  () => ({ cut: false, ok: true, text, tokens: 1 });
const NEWS = "Two calls opened";
const findsNews = says(NEWS);
const findsNothing = says("Nothing new.");
// What the AI service does with the next request.
let answer = fails;

const IPHONE = path.join(import.meta.dirname, "../mobile/ios/Core");

// Everything that a test of the iPhone app's core printed, also when it failed.
const iphone = async (
  suite: string,
  settings: Record<string, string>
): Promise<string> =>
  // oxlint-disable-next-line promise/avoid-new -- execFile takes a callback, and promisified it hides the output of a failure
  await new Promise((resolve) => {
    execFile(
      "swift",
      ["test", "--filter", suite],
      {
        cwd: IPHONE,
        env: { ...process.env, ...settings },
        maxBuffer: 2 ** 24,
        timeout: 300_000,
      },
      (error, stdout, stderr) => {
        resolve(`${stdout}\n${stderr}\n${error?.message ?? ""}`);
      }
    );
  });

// Whether each request of a routine here is marked, the oldest first.
const marks = (store: PhoneStore, conversationId: string): boolean[] =>
  [...store.messages.values()]
    .filter(
      (m) => m.conversationId === conversationId && m.author.kind === "routine"
    )
    .toSorted((a, b) => a.at - b.at)
    .map((m) => m.noNews);

const changesHeard = (page: Page): number =>
  page.events().filter((e) => e.type === "routines_changed").length;

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "a routine's run, on the phone",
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
      const service: AgentService = {
        model: "test",
        reply: async () => await answer(),
      };
      pages = new PostgresChatPages(pool, revocationsOf(alpha), {
        agents: { service },
        installation: { name: "Pomar" },
        log: () => {},
      });
      serveChannels(pages, pool);
      await pages.start();
      // The server's sign-in, in short: whom the header names, or a phone's cookie.
      http = createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const who =
          req.headers["x-person"] ??
          (req.headers.cookie === `tucano=${KEY}` ? owner.id : null);
        if (who !== owner.id || !pages.handles(url.pathname)) {
          res.writeHead(401).end();
          return;
        }
        pages.handle(req, res, url, owner);
      });
      http.listen(0, "127.0.0.1");
      await once(http, "listening");
      // oxlint-disable-next-line no-unsafe-type-assertion -- it listens on a port, never on a pipe
      origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
      app = await phoneApp();
      boss = await openPage(origin, { "x-person": owner.id });
      closing.push(boss.close);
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

    // A routine in a direct conversation with its agent, and that conversation open on the phone.
    const setup = async () => {
      serial += 1;
      const agent = await boss.call<Agent>("createAgent", {
        handle: `keeper-${serial}`,
        name: `Keeper ${serial}`,
      });
      const dm = await boss.call<string>("openDm", { agentId: agent.id });
      const input: RoutineInput = {
        agentId: agent.id,
        conversationId: dm,
        enabled: true,
        name: "Calls",
        prompt: "Sum up the open calls",
        schedule: { days: [1], time: "09:00" },
        scope: "me",
      };
      const { id } = await boss.call<Routine>("saveRoutine", {
        routine: input,
      });
      const server = { id: randomUUID(), origin, pin: null };
      // The app as it opens on this phone, with what an earlier one left there.
      const open = (): PhoneStore => {
        const opened = new app.Store(server, KEY);
        closing.push(() => {
          opened.stop();
        });
        return opened;
      };
      const store = open();
      store.start();
      await waitFor("the phone opens", () => store.phase === "live");
      store.opened(dm);
      const run = async (): Promise<void> => {
        await boss.call("runRoutine", { id });
      };
      const save = async (change: Partial<RoutineInput>): Promise<void> => {
        await boss.call("saveRoutine", {
          routine: { ...input, id, ...change },
        });
      };
      const offered = () => store.replyAttempts(dm, null).map((r) => r.attempt);
      return { dm, id, offered, open, run, save, store };
    };
    type Setup = Awaited<ReturnType<typeof setup>>;

    const changes: { change: (d: Setup) => Promise<unknown>; how: string }[] = [
      {
        change: async ({ save }) => {
          await save({ prompt: "Sum up the closed calls" });
        },
        how: "changed",
      },
      {
        change: async ({ save }) => {
          await save({ enabled: false });
        },
        how: "turned off",
      },
      {
        change: async ({ id }) => await boss.call("removeRoutine", { id }),
        how: "deleted",
      },
    ];

    it.each(changes)(
      "takes away both buttons as soon as the routine is $how, with the conversation open",
      async ({ change }) => {
        const failed = await setup();
        answer = fails;
        await failed.run();
        await waitFor("Try again shows", () => failed.offered()[0] === "retry");
        const short = await setup();
        answer = isCut;
        await short.run();
        await waitFor(
          "Continue shows",
          () => short.offered()[0] === "continue"
        );

        for (const d of [failed, short]) {
          // oxlint-disable-next-line no-await-in-loop -- one routine after the other, as a person changes them
          await change(d);
          // oxlint-disable-next-line no-await-in-loop -- one routine after the other, as a person changes them
          await waitFor("the button goes", () => d.offered().length === 0);
        }
        // What failed is still said, now with nothing to try.
        expect(failed.store.replyOver(failed.dm, null)).toMatchObject({
          refusal: null,
        });
      },
      90_000
    );

    it("keeps the button when only the routine's name changes", async () => {
      const d = await setup();
      answer = fails;
      await d.run();
      await waitFor("Try again shows", () => d.offered()[0] === "retry");
      const before = changesHeard(boss);
      await d.save({ name: "Every call" });
      await waitFor("the server says it", () => changesHeard(boss) > before);
      // A read that goes out after the phone's own ends after it.
      await d.store.request("agentReplies", { conversationId: d.dm });
      expect(d.offered()).toStrictEqual(["retry"]);
    }, 90_000);

    it("says that the routine changed, not the access, of a run it ended", async () => {
      const d = await setup();
      const asked = latch();
      const go = latch();
      answer = async () => {
        asked.open();
        await go.opened;
        return cut;
      };
      await d.run();
      await asked.opened;
      await d.save({ enabled: false });
      await waitFor(
        "the phone reads why",
        () => d.store.replyOver(d.dm, null)?.refusal === "routine"
      );
      go.open();
      expect(d.offered()).toStrictEqual([]);
    }, 90_000);

    it("marks the request of a run with nothing new, at once and when the app opens again, and no other", async () => {
      const d = await setup();
      answer = findsNews;
      await d.run();
      await waitFor("the answer shows", () =>
        [...d.store.messages.values()].some(
          (m) => m.conversationId === d.dm && m.text === NEWS
        )
      );
      expect(marks(d.store, d.dm)).toStrictEqual([false]);

      const go = latch();
      answer = async () => {
        await go.opened;
        return await findsNothing();
      };
      await d.run();
      await waitFor(
        "the request shows",
        () => marks(d.store, d.dm).length === 2
      );
      expect(marks(d.store, d.dm)).toStrictEqual([false, false]);
      go.open();
      await waitFor("it is marked", () => marks(d.store, d.dm).at(-1) === true);
      expect(marks(d.store, d.dm)).toStrictEqual([false, true]);

      d.store.stop();
      const again = d.open();
      again.start();
      await waitFor("the phone opens again", () => again.phase === "live");
      expect(marks(again, d.dm)).toStrictEqual([false, true]);
      again.stop();
      // Not started, it has only the copy that the phone keeps.
      expect(marks(d.open(), d.dm)).toStrictEqual([false, true]);
    }, 90_000);

    it.skipIf(process.platform !== "darwin")(
      "marks the same requests in the iPhone app's core",
      async () => {
        const d = await setup();
        const steps = [findsNews, findsNothing];
        answer = async () => await (steps.shift() ?? fails)();
        const said = await iphone("LiveQuietRunTests", {
          TUCANO_TEST_LINK: `${origin}/?token=${KEY}`,
          TUCANO_TEST_QUIET: d.id,
        });
        // A filter that finds no test, or one that is skipped, ends well too.
        expect(said).toContain(
          'Test "a run with nothing new marks its request, live and when the app opens again; an answered one doesn\'t" passed'
        );
        expect(steps).toStrictEqual([]);
      },
      330_000
    );
  }
);
