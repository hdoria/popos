// Told while the app is closed, on PostgreSQL (docs/postgres-push.md): who is
// told of what and on which device, what leaves the server, and that a device
// signed out of here is told of nothing more, however that came about. The
// push services are fake. Real PostgreSQL in Docker: only with POSTGRES_PROOF=1.

/* oxlint-disable no-await-in-loop -- one installation is shared: its steps go in order */
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { PostgresAgents } from "../src/core/postgres/agents";
import { deviceIdOf } from "../src/core/postgres/devices";
import { openAiService } from "../src/core/postgres/openai-responses";
import type { HttpAnswer } from "../src/core/postgres/openai-responses";
import { PostgresPeople } from "../src/core/postgres/people";
import { serveChannels } from "../src/server/postgres-channels";
import { PostgresChatPages } from "../src/server/postgres-chat";
import { serveMessageEdits } from "../src/server/postgres-message-edits";
import { servePeople } from "../src/server/postgres-people";
import { servePush, startPush } from "../src/server/postgres-push";
import type { Push } from "../src/server/postgres-push";
import { L } from "../src/shared/lang";
import type { PushLevel } from "../src/shared/push";
import { openPage } from "./helpers/postgres-page";
import type { Page } from "./helpers/postgres-page";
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
import { pushBrowser } from "./helpers/push-browser";

const HOST = "https://fcm.googleapis.com/fcm/send";

const answered = (...output: object[]): HttpAnswer => ({
  json: async () => await Promise.resolve({ output, status: "completed" }),
  status: 200,
});
const said = (text: string): HttpAnswer =>
  answered({ content: [{ text, type: "output_text" }], type: "message" });
const calls = (name: string, args: unknown): HttpAnswer =>
  answered({
    arguments: JSON.stringify(args),
    call_id: "call_1",
    id: "fc_1",
    name,
    status: "completed",
    type: "function_call",
  });

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "ok";
}

// One word each, so that "@" and it is enough to call them.
const nameOf = (personId: string): string => personId.replace("person-", "Bia");

// Someone's browser, signed in and with its page open.
interface Device {
  endpoint: string;
  id: string;
  keys: { auth: string; p256dh: string };
  page: Page;
  subscribe: (
    level: PushLevel,
    more?: Record<string, unknown>
  ) => Promise<unknown>;
  // Which conversation its page has on screen, or that it is out of sight.
  // `word`: which of the page's words it is, as the page counts them.
  view: (
    conversationId: string | null,
    hidden?: boolean,
    word?: number
  ) => Promise<void>;
}

const levelOn = async ({ page }: Device): Promise<unknown> =>
  await page.call("webPush", {});

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "told while the app is closed",
  () => {
    let alpha: ProofInstallation;
    let root = "";
    let sql: Pool;
    let serial = 0;
    const fresh = (): number => {
      serial += 1;
      return serial;
    };

    let base = "";
    let http: Server;
    let pages: PostgresChatPages;
    let people: PostgresPeople;
    let pool: Pool;
    let push: Push;
    let agents: PostgresAgents;
    let opened: Page[] = [];
    let logged: string[] = [];
    // What the service of each browser was handed, opened as it would.
    let got: { endpoint: string; note: unknown }[] = [];
    const browsers = new Map<string, ReturnType<typeof pushBrowser>>();
    let service: (endpoint: string) => Promise<Response>;
    let respond: () => HttpAnswer;

    const request: typeof fetch = async (input, init) => {
      const endpoint = input instanceof Request ? input.url : input.toString();
      const body = await new Response(init?.body).arrayBuffer();
      const words = browsers.get(endpoint)?.read(Buffer.from(body)) ?? "null";
      const note: unknown = JSON.parse(words);
      got.push({ endpoint, note });
      return await service(endpoint);
    };

    const serve = async (
      req: IncomingMessage,
      res: ServerResponse
    ): Promise<void> => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const [, key] = (req.headers.cookie ?? "").split("tucano=");
      const person = await people.authenticate(key);
      if (person === undefined || !pages.handles(url.pathname)) {
        res.writeHead(401).end();
        return;
      }
      pages.handle(req, res, url, person, deviceIdOf(key));
    };

    const enter = async (personId: string): Promise<Device> => {
      const made = await people.deviceKey(personId, "test", 1, Date.now());
      const key = made?.key ?? "";
      const page = await openPage(base, { cookie: `tucano=${key}` });
      opened.push(page);
      const browser = pushBrowser();
      const endpoint = `${HOST}/${fresh()}`;
      browsers.set(endpoint, browser);
      return {
        endpoint,
        id: deviceIdOf(key) ?? "",
        keys: browser.keys,
        page,
        subscribe: async (level, more = {}) =>
          await page.call(
            "setWebPush",
            level === "off"
              ? { level }
              : { ...browser.keys, endpoint, lang: "en", level, ...more }
          ),
        view: async (conversationId, hidden, word) => {
          const { status } = await fetch(
            `${base}/viewing?c=${encodeURIComponent(page.id)}`,
            {
              body: JSON.stringify({ conversationId, hidden, word }),
              headers: {
                "content-type": "application/json",
                cookie: `tucano=${key}`,
                origin: base,
              },
              method: "POST",
            }
          );
          expect(status).toBe(204);
        },
      };
    };
    const newcomer = async (): Promise<string> => {
      const id = `person-${fresh()}`;
      await sql.query(
        "INSERT INTO people (id, name, role, created_at) VALUES ($1, $2, 'member', 1)",
        [id, nameOf(id)]
      );
      return id;
    };
    const room = async (...members: string[]): Promise<string> =>
      await boss.page.call<string>("createChannel", {
        name: `room-${fresh()}`,
        people: [FIXTURE.owner, ...members],
      });
    const settle = async (): Promise<void> => {
      await pages.replies.idle();
      await pages.chat.idle();
      await push.idle();
    };
    const say = async (
      from: Device,
      conversationId: string,
      text: string,
      more: object = {}
    ): Promise<string> => {
      await from.page.call("sendMessage", { conversationId, text, ...more });
      await settle();
      const { rows } = await sql.query<{ id: string }>(
        "SELECT id FROM messages WHERE conversation_id = $1 AND author_kind = 'person' ORDER BY seq DESC LIMIT 1",
        [conversationId]
      );
      return rows[0]?.id ?? "";
    };
    // What each of these was told until now, by its words; and it counts for
    // nothing after.
    const told = async (...devices: Device[]): Promise<string[][]> => {
      await settle();
      const all = got;
      got = [];
      return devices.map(({ endpoint }) =>
        all
          .filter((one) => one.endpoint === endpoint)
          .map(({ note }) =>
            typeof note === "object" && note !== null && "body" in note
              ? String(note.body)
              : ""
          )
      );
    };
    const kept = async (device: Device): Promise<number> => {
      const { rows } = await sql.query(
        "SELECT 1 FROM push_devices WHERE endpoint = $1",
        [device.endpoint]
      );
      return rows.length;
    };
    // Its service is always busy, and `change` happens before the second try.
    // Returns how that went.
    const meanwhile = (
      device: Device,
      change: () => Promise<unknown>
    ): (() => string) => {
      let went = "";
      service = async (endpoint) => {
        if (endpoint !== device.endpoint) {
          return new Response(null, { status: 201 });
        }
        if (went === "") {
          went = await refusal(change());
        }
        return new Response(null, {
          headers: { "retry-after": "0" },
          status: 503,
        });
      };
      return () => went;
    };
    // Says no to what an agent asked there, from another screen: its message is
    // still to be read.
    const refuse = async (conversationId: string): Promise<void> => {
      const { rows } = await sql.query<{ id: string }>(
        "SELECT id FROM tool_approvals WHERE conversation_id = $1",
        [conversationId]
      );
      await boss.page.call("decideApproval", {
        decision: "refused",
        id: rows[0]?.id,
      });
    };
    let boss: Device;

    const APPROVE = "Something is waiting for your approval.";
    const ASKED = "An agent asked you a question.";
    const NEW = "You have new messages.";
    const NAMED = "You were mentioned.";
    const REPLY = "New reply in a thread you follow.";
    const DIRECT = "You have a new direct message.";

    beforeAll(async () => {
      root = path.join(mkdtempSync(path.join(tmpdir(), "pg-push-")), "proof");
      mkdirSync(root);
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("An installation is needed");
      }
      alpha = first;
      sql = new Pool(connection(alpha, "admin"));
      sql.on("error", () => {});
    }, 300_000);

    beforeEach(async () => {
      opened = [];
      logged = [];
      got = [];
      service = async () =>
        await Promise.resolve(new Response(null, { status: 201 }));
      respond = () => said("Noted.");
      pool = await startInstallation(alpha);
      people = new PostgresPeople(pool);
      push = startPush(pool, {
        brand: "Pomar",
        installationId: "one",
        key: Buffer.alloc(32, 7),
        request,
        site: "https://a.example",
      });
      const ai = openAiService(
        { TUCANO_OPENAI_API_KEY: "sk-test-not-a-real-key-0000" },
        async () => await Promise.resolve(respond())
      );
      pages = new PostgresChatPages(pool, revocationsOf(alpha), {
        arrived: push.arrived,
        installation: { name: "Pomar" },
        log: (line) => {
          logged.push(line);
        },
        ...(ai ? { agents: { service: ai } } : {}),
      });
      agents = new PostgresAgents(pool, pages.chat);
      serveChannels(pages, pool);
      serveMessageEdits(pages, pool);
      // Nobody is let back in here: a link that would is only what lets the
      // server suspend.
      servePeople(pages, pool, () => ({
        browser: "",
        code: "",
        expiresAt: 0,
        link: "",
        phone: "",
      }));
      servePush(pages, push);
      await pages.start();
      http = createServer((req, res) => {
        void serve(req, res);
      });
      http.listen(0, "127.0.0.1");
      await once(http, "listening");
      // oxlint-disable-next-line no-unsafe-type-assertion -- it listens on a port, never on a pipe
      base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
      boss = await enter(FIXTURE.owner);
    }, 60_000);

    afterEach(async () => {
      for (const page of opened) {
        page.close();
      }
      await pages.stop();
      await push.stop();
      http.closeAllConnections();
      http.close();
      await pool.end();
    }, 60_000);

    afterAll(async () => {
      await sql.end();
      if (existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      discardRevocations(defaultRevocations(root));
    }, 120_000);

    describe("choosing", () => {
      it("is each device's own, and nothing until its person says so", async () => {
        const bia = await newcomer();
        const [phone, desk] = [await enter(bia), await enter(bia)];
        await expect(levelOn(phone)).resolves.toStrictEqual({
          level: "off",
          publicKey: push.publicKey,
        });
        await phone.subscribe("mine");
        await expect(levelOn(phone)).resolves.toMatchObject({ level: "mine" });
        await expect(levelOn(desk)).resolves.toMatchObject({ level: "off" });
        await phone.subscribe("all");
        await expect(levelOn(phone)).resolves.toMatchObject({ level: "all" });
        // Another person's device is never theirs to turn off.
        await desk.subscribe("off");
        await expect(levelOn(phone)).resolves.toMatchObject({ level: "all" });
        await phone.subscribe("off");
        await expect(levelOn(phone)).resolves.toMatchObject({ level: "off" });
        await expect(kept(phone)).resolves.toBe(0);
      });

      it("takes only the address and the keys of a browser", async () => {
        const phone = await enter(await newcomer());
        for (const wrong of [
          { endpoint: "https://127.0.0.1/x" },
          { endpoint: "http://fcm.googleapis.com/x" },
          { endpoint: "" },
          { auth: "short" },
          { p256dh: "AAAA" },
          { lang: "none" },
        ]) {
          await expect(refusal(phone.subscribe("all", wrong))).resolves.toBe(
            L("server.postgresPush.notThisBrowser")
          );
        }
        await expect(
          refusal(
            phone.subscribe("all", { endpoint: `${HOST}/${"a".repeat(1100)}` })
          )
        ).resolves.not.toBe("ok");
        await expect(
          refusal(phone.page.call("setWebPush", { level: "loud" }))
        ).resolves.not.toBe("ok");
        await expect(kept(phone)).resolves.toBe(0);
      });

      it("passes with the browser to whoever signs in there next", async () => {
        const [bia, caio] = [await newcomer(), await newcomer()];
        const [first, second] = [await enter(bia), await enter(caio)];
        const channel = await room(bia, caio);
        await first.subscribe("all");
        await second.subscribe("all", {
          ...first.keys,
          endpoint: first.endpoint,
        });
        await say(boss, channel, "hello");
        await expect(told(first)).resolves.toStrictEqual([[NEW]]);
        const { rows } = await sql.query(
          "SELECT k.person_id FROM push_devices d JOIN person_keys k ON k.hash = d.key_hash WHERE d.endpoint = $1",
          [first.endpoint]
        );
        expect(rows).toStrictEqual([{ person_id: caio }]);
      });
    });

    describe("who is told", () => {
      it("tells those who chose it of everything, the others of what is for them", async () => {
        const [bia, caio] = [await newcomer(), await newcomer()];
        const [all, mine] = [await enter(bia), await enter(bia)];
        const other = await enter(caio);
        await all.subscribe("all");
        await mine.subscribe("mine");
        const channel = await room(bia, caio);
        await say(boss, channel, "good morning");
        await expect(told(all, mine, other)).resolves.toStrictEqual([
          [NEW],
          [],
          [],
        ]);
        await say(boss, channel, `@${nameOf(bia)} look at this`);
        await expect(told(all, mine)).resolves.toStrictEqual([
          [NAMED],
          [NAMED],
        ]);
        // What she writes herself is no news to her, on any device.
        const hers = await say(all, channel, "looking");
        await expect(told(all, mine)).resolves.toStrictEqual([[], []]);
        await say(boss, channel, "thanks", { threadId: hers });
        await expect(told(all, mine)).resolves.toStrictEqual([
          [REPLY],
          [REPLY],
        ]);
        const pair = await boss.page.call<string>("openPair", {
          personId: bia,
        });
        await say(boss, pair, "just the two of us");
        await expect(told(all, mine, other)).resolves.toStrictEqual([
          [DIRECT],
          [DIRECT],
          [],
        ]);
        await all.subscribe("off");
        await say(boss, pair, "still there?");
        await expect(told(all, mine)).resolves.toStrictEqual([[], [DIRECT]]);
      });

      it("says only that something came, in the language of the device", async () => {
        const bia = await newcomer();
        const phone = await enter(bia);
        await phone.subscribe("all", { lang: "pt" });
        const channel = await room(bia);
        const thread = await say(phone, channel, "a root");
        got = [];
        await say(boss, channel, `@${nameOf(bia)} the secret is 42`);
        await say(boss, channel, "and more", { threadId: thread });
        expect(got).toStrictEqual([
          {
            endpoint: phone.endpoint,
            note: {
              again: true,
              body: "Mencionaram você.",
              conversationId: channel,
              tag: `mention:${channel}`,
              title: "Pomar",
            },
          },
          {
            endpoint: phone.endpoint,
            note: {
              again: true,
              body: "Nova resposta em uma conversa que você acompanha.",
              conversationId: channel,
              tag: `reply:${channel}`,
              threadId: thread,
              title: "Pomar",
            },
          },
        ]);
      });

      it("tells nobody who is looking at the conversation", async () => {
        const bia = await newcomer();
        const [phone, desk] = [await enter(bia), await enter(bia)];
        await phone.subscribe("all");
        const [channel, other] = [await room(bia), await room(bia)];
        const post = async (): Promise<string[]> => {
          await say(boss, channel, "news");
          const [heard = []] = await told(phone);
          return heard;
        };
        await phone.view(channel);
        await expect(post()).resolves.toStrictEqual([]);
        // The phone locks with it open.
        await phone.view(channel, true);
        await expect(post()).resolves.toStrictEqual([NEW]);
        // Open at the desk, it is being read there.
        await desk.view(channel);
        await expect(post()).resolves.toStrictEqual([]);
        // The phone comes back on another, and hides again: the desk still is.
        await phone.view(other);
        await phone.view(other, true);
        await expect(post()).resolves.toStrictEqual([]);
        await desk.view(null);
        await expect(post()).resolves.toStrictEqual([NEW]);
      });

      it("takes the latest word of a page, whatever the order they come in", async () => {
        const bia = await newcomer();
        const phone = await enter(bia);
        await phone.subscribe("all");
        const channel = await room(bia);
        // Locked and unlocked again: the word of the first comes last.
        await phone.view(channel, false, 2);
        await phone.view(channel, true, 1);
        await say(boss, channel, "news");
        await expect(told(phone)).resolves.toStrictEqual([[]]);
        await phone.view(channel, true, 3);
        await phone.view(channel, false, 2);
        await say(boss, channel, "more news");
        await expect(told(phone)).resolves.toStrictEqual([[NEW]]);
      });

      it("tells once of a message sent twice", async () => {
        const bia = await newcomer();
        const phone = await enter(bia);
        await phone.subscribe("all");
        const channel = await room(bia);
        await say(boss, channel, "once", { clientId: "the-same" });
        await say(boss, channel, "once", { clientId: "the-same" });
        await expect(told(phone)).resolves.toStrictEqual([[NEW]]);
      });

      it("tells whoever an agent answers, asks or waits for", async () => {
        const name = `Bot${fresh()}`;
        const bot = await agents.create(FIXTURE.owner, {
          handle: name.toLowerCase(),
          name,
        });
        const dm = await agents.openDm(FIXTURE.owner, bot.id);
        await boss.subscribe("mine");
        await say(boss, dm.id, "good morning");
        await expect(told(boss)).resolves.toStrictEqual([[DIRECT]]);
        respond = () => calls("create_channel", { name: `plan-${fresh()}` });
        await say(boss, dm.id, "open a channel");
        await expect(told(boss)).resolves.toStrictEqual([[APPROVE]]);
        const curious = await agents.create(FIXTURE.owner, {
          handle: `${name.toLowerCase()}-2`,
          name: `${name}b`,
        });
        const asking = await agents.openDm(FIXTURE.owner, curious.id);
        respond = () =>
          calls("ask_question", {
            choices: ["May", "June"],
            question: "When?",
          });
        await say(boss, asking.id, "write the report");
        await expect(told(boss)).resolves.toStrictEqual([[ASKED]]);
      });
    });

    describe("a device signed out of here", () => {
      const WAYS: [string, (device: Device, id: string) => Promise<unknown>][] =
        [
          ["turned off", async (one) => await one.subscribe("off")],
          [
            "disconnected",
            async (one) => await one.page.call("removeDevice", { id: one.id }),
          ],
          [
            "suspended",
            async (_, id) => await boss.page.call("suspendPerson", { id }),
          ],
          [
            "removed",
            async (_, id) => await boss.page.call("removePerson", { id }),
          ],
          [
            "gone on their own",
            async (one) => await one.page.call("leave", {}),
          ],
        ];

      it.each(WAYS)(
        "is told nothing more, not even what was waiting: %s",
        async (_, end) => {
          const [bia, caio] = [await newcomer(), await newcomer()];
          const [phone, other] = [await enter(bia), await enter(caio)];
          await phone.subscribe("all");
          await other.subscribe("all");
          const channel = await room(bia, caio);
          const ended = meanwhile(phone, async () => await end(phone, bia));
          await say(boss, channel, "one");
          expect(ended()).toBe("ok");
          await expect(kept(phone)).resolves.toBe(0);
          await say(boss, channel, "two");
          await expect(told(phone, other)).resolves.toStrictEqual([
            [NEW],
            [NEW, NEW],
          ]);
        }
      );
    });

    describe("a notice that waits for another try", () => {
      interface Waiting {
        channel: string;
        desk: Device;
        id: string;
      }
      const all = { agents: [], channels: [], mode: "all", sectors: [] };
      const OPEN = "the open channel is no longer theirs to see";
      const CHANGES: [string, number, (w: Waiting) => Promise<unknown>][] = [
        ["nothing changed", 3, async () => await Promise.resolve("")],
        [
          "they were taken out of the channel",
          1,
          async ({ channel }) =>
            await boss.page.call("setChannelPeople", {
              id: channel,
              people: [FIXTURE.owner],
            }),
        ],
        [
          OPEN,
          1,
          async ({ id }) =>
            await boss.page.call("setPersonAccess", {
              access: { ...all, mode: "picked" },
              id,
              wasAccess: all,
            }),
        ],
        [
          "the message was deleted",
          1,
          async ({ channel }) => {
            const { rows } = await sql.query<{ id: string }>(
              "SELECT id FROM messages WHERE conversation_id = $1",
              [channel]
            );
            await boss.page.call("deleteMessage", { messageId: rows[0]?.id });
          },
        ],
        [
          "they read it on another device",
          1,
          async ({ channel, desk }) =>
            await desk.page.call("markRead", { conversationId: channel }),
        ],
      ];

      it.each(CHANGES)("%s: leaves %i times", async (name, times, change) => {
        const id = await newcomer();
        const [phone, desk] = [await enter(id), await enter(id)];
        await phone.subscribe("all");
        const channel =
          name === OPEN
            ? await boss.page.call<string>("createChannel", {
                name: `open-${fresh()}`,
              })
            : await room(id);
        const went = meanwhile(
          phone,
          async () => await change({ channel, desk, id })
        );
        await say(boss, channel, "one");
        expect(went()).toBe("ok");
        await expect(told(phone)).resolves.toStrictEqual([
          Array.from({ length: times }, () => NEW),
        ]);
        // The device itself is still one to tell.
        await expect(kept(phone)).resolves.toBe(1);
      });
    });

    // Apple's service refuses `localhost`, and takes a message without one.
    it.each([
      ["https://a.example/os", "https://a.example/os"],
      ["http://localhost:7337", undefined],
      ["http://127.0.0.1:7337", undefined],
    ])("says to the service whose server it is: %s", async (site, sub) => {
      const bia = await newcomer();
      const phone = await enter(bia);
      await phone.subscribe("all");
      const channel = await room(bia);
      const id = await say(boss, channel, "one");
      const notes: string[] = [];
      const other = startPush(pool, {
        brand: "Pomar",
        installationId: "one",
        key: Buffer.alloc(32, 7),
        request: async (_, init) => {
          notes.push(new Headers(init?.headers).get("authorization") ?? "");
          return await Promise.resolve(new Response(null, { status: 201 }));
        },
        site,
      });
      other.arrived({
        message: { conversationId: channel, id },
        viewing: () => false,
      });
      await other.idle();
      await other.stop();
      expect(notes).toHaveLength(1);
      const [, claims = ""] = notes.join("").split(".");
      const note = Buffer.from(claims, "base64url").toString("utf-8");
      expect(JSON.parse(note)).toMatchObject({
        aud: "https://fcm.googleapis.com",
        ...(sub === undefined ? {} : { sub }),
      });
      expect(note.includes('"sub"')).toBe(sub !== undefined);
    });

    it("tells of a message like the rest once its approval is decided", async () => {
      const name = `Bot${fresh()}`;
      const bot = await agents.create(FIXTURE.owner, {
        handle: name.toLowerCase(),
        name,
      });
      const dm = await agents.openDm(FIXTURE.owner, bot.id);
      await boss.subscribe("mine");
      respond = () => calls("create_channel", { name: `plan-${fresh()}` });
      const went = meanwhile(boss, async () => {
        await refuse(dm.id);
      });
      await say(boss, dm.id, "open a channel");
      expect(went()).toBe("ok");
      const heard = got.filter(({ endpoint }) => endpoint === boss.endpoint);
      expect(heard.map(({ note }) => note)).toMatchObject([
        { body: APPROVE, tag: `approval:${dm.id}` },
        { body: DIRECT, tag: `direct:${dm.id}` },
        { body: DIRECT, tag: `direct:${dm.id}` },
      ]);
    });

    it("waits with those like it once its approval is decided", async () => {
      const name = `Bot${fresh()}`;
      const bot = await agents.create(FIXTURE.owner, {
        handle: name.toLowerCase(),
        name,
      });
      const dm = await agents.openDm(FIXTURE.owner, bot.id);
      await boss.subscribe("mine");
      const at: number[] = [];
      service = async (endpoint) => {
        if (endpoint !== boss.endpoint) {
          return new Response(null, { status: 201 });
        }
        at.push(performance.now());
        if (at.length === 1) {
          // Read, so that only the time asked for it is left.
          await boss.page.call("markRead", { conversationId: dm.id });
        } else if (at.length === 2) {
          await refuse(dm.id);
        }
        // Three seconds for the first, which is a direct message; none for the
        // approval.
        return at.length > 2
          ? new Response(null, { status: 201 })
          : new Response(null, {
              headers: { "retry-after": at.length === 1 ? "3" : "0" },
              status: 503,
            });
      };
      await say(boss, dm.id, "good morning");
      respond = () => calls("create_channel", { name: `plan-${fresh()}` });
      await say(boss, dm.id, "open a channel");
      await vi.waitFor(() => {
        expect(at).toHaveLength(3);
      }, 10_000);
      await settle();
      const heard = got.filter(({ endpoint }) => endpoint === boss.endpoint);
      expect(heard.map(({ note }) => note)).toMatchObject([
        { tag: `direct:${dm.id}` },
        { tag: `approval:${dm.id}` },
        { tag: `direct:${dm.id}` },
      ]);
      const [first = 0, , last = 0] = at;
      expect(last - first).toBeGreaterThanOrEqual(3000);
    }, 30_000);

    it("tells no more of what waits for someone once they open it", async () => {
      const name = `Bot${fresh()}`;
      const bot = await agents.create(FIXTURE.owner, {
        handle: name.toLowerCase(),
        name,
      });
      const dm = await agents.openDm(FIXTURE.owner, bot.id);
      await boss.subscribe("mine");
      const desk = await enter(FIXTURE.owner);
      respond = () => calls("create_channel", { name: `plan-${fresh()}` });
      const went = meanwhile(boss, async () => {
        await desk.view(dm.id);
      });
      await say(boss, dm.id, "open a channel");
      expect(went()).toBe("ok");
      await expect(told(boss)).resolves.toStrictEqual([[APPROVE]]);
    });

    describe("a service that says no", () => {
      it("is not written to again once the browser is gone", async () => {
        const bia = await newcomer();
        const phone = await enter(bia);
        await phone.subscribe("all");
        const channel = await room(bia);
        service = async () =>
          await Promise.resolve(new Response(null, { status: 410 }));
        await say(boss, channel, "one");
        await say(boss, channel, "two");
        await expect(told(phone)).resolves.toStrictEqual([[NEW]]);
        await expect(kept(phone)).resolves.toBe(0);
      });

      it("keeps an address the browser gave meanwhile", async () => {
        const bia = await newcomer();
        const phone = await enter(bia);
        await phone.subscribe("all");
        const channel = await room(bia);
        const newer = `${HOST}/newer-${fresh()}`;
        service = async () => {
          await phone.subscribe("all", { endpoint: newer });
          return new Response(null, { status: 410 });
        };
        await say(boss, channel, "one");
        const { rows } = await sql.query(
          "SELECT 1 FROM push_devices WHERE endpoint = $1",
          [newer]
        );
        expect(rows).toHaveLength(1);
      });

      it("never holds a message, and is told of without an address", async () => {
        const bia = await newcomer();
        const phone = await enter(bia);
        await phone.subscribe("all");
        const channel = await room(bia);
        const lines = vi.spyOn(console, "error").mockImplementation(() => {});
        service = async () =>
          await Promise.resolve(new Response("bad key", { status: 403 }));
        await expect(say(boss, channel, "one")).resolves.not.toBe("");
        service = async () => await Promise.reject(new Error("no network"));
        await expect(say(boss, channel, "two")).resolves.not.toBe("");
        const written = [...lines.mock.calls];
        lines.mockRestore();
        await expect(kept(phone)).resolves.toBe(1);
        expect(written).toStrictEqual([
          ["push: a service refused a notice (403)"],
        ]);
        expect(logged).toStrictEqual([]);
      });
    });
  }
);
