// The AI accounts as the phone app reaches them: its own line
// (mobile/android/src/core/Link.ts) and its own sign-in (SignInDesk.ts) against
// the server's methods over HTTP, on PostgreSQL. A server invented for the
// app's tests takes whatever it is sent, and this one doesn't: the line leaves
// out parameters that are empty, for one. The iPhone's core sends the same.
// The provider's program is a stand-in and no account is real. Needs Docker:
// runs only with POSTGRES_PROOF=1.
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { PlanAccounts } from "../src/core/engines/plan-accounts";
import { openAccounts } from "../src/core/postgres/ai-accounts";
import { PostgresAiConnections } from "../src/core/postgres/ai-connections";
import { aiKeys } from "../src/core/postgres/ai-keys";
import { serveAi } from "../src/server/postgres-ai";
import { PostgresChatPages } from "../src/server/postgres-chat";
import type { Person } from "../src/shared/types";
import {
  fakeClaude,
  GOOD,
  listen,
  PAGE,
  programs,
  unconfined,
} from "./helpers/fake-claude";
import type { FakeClaude } from "./helpers/fake-claude";
import {
  cleanProof,
  FIXTURE,
  loadProof,
  prepareProof,
  revocationsOf,
  startInstallation,
} from "./helpers/postgres-proof";

// What the test uses of the app's core. The app has its own type check, with
// other rules, so its files are reached by their path.
interface PhoneLink {
  call: (method: string, params?: unknown, type?: unknown) => Promise<unknown>;
  incoming: (hear: (incoming: unknown) => void) => () => void;
}
interface Here {
  accounts: { id: string; name: string; state: string }[];
}
interface Phone {
  AiHere: { installation: unknown; own: unknown };
  Link: new (
    origin: string,
    token: string,
    pin: null,
    opening: undefined,
    http: unknown
  ) => PhoneLink;
  SignInDesk: new (line: {
    request: (method: string, params: unknown) => Promise<unknown>;
  }) => {
    connect: (provider: string, base: string) => Promise<void>;
    finish: (code: string) => Promise<void>;
    leave: () => Promise<void>;
    name: string;
    step: { kind: string; url?: string; why?: string };
  };
  fetchHttp: unknown;
}

const CORE = path.join(import.meta.dirname, "../mobile/android/src/core");
const fromPhone = async (): Promise<Phone> => {
  const [accounts, link, desk, http] = await Promise.all([
    vi.importActual<Pick<Phone, "AiHere">>(path.join(CORE, "AiAccounts.ts")),
    vi.importActual<Pick<Phone, "Link">>(path.join(CORE, "Link.ts")),
    vi.importActual<Pick<Phone, "SignInDesk">>(
      path.join(CORE, "SignInDesk.ts")
    ),
    vi.importActual<Pick<Phone, "fetchHttp">>(path.join(CORE, "Http.ts")),
  ]);
  return { ...accounts, ...link, ...desk, ...http };
};

const { member, owner } = FIXTURE;
const PEOPLE = new Map<string, Person>([
  ["owner-key", { id: owner, about: "", name: "Owner", role: "owner" }],
  ["member-key", { id: member, about: "", name: "Member", role: "member" }],
]);

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "the AI accounts from the phone app, on PostgreSQL",
  () => {
    let root = "";
    let origin = "";
    let phone: Phone;
    let claude: FakeClaude;
    const ends: (() => unknown)[] = [];

    // The app's line, once it is open.
    const line = async (token: string) => {
      const link = new phone.Link(
        origin,
        token,
        null,
        undefined,
        phone.fetchHttp
      );
      const heard: string[] = [];
      ends.push(
        link.incoming((incoming) => {
          heard.push(JSON.stringify(incoming));
        })
      );
      await expect.poll(() => heard.length).toBeGreaterThan(0);
      // News comes down only to a line that has what it is news of.
      await link.call("snapshot");
      return { heard, link };
    };

    // The app's sign-in, told of a refusal as its Store tells it.
    const deskOn = (link: PhoneLink) =>
      new phone.SignInDesk({
        request: async (method, params) => {
          try {
            return await link.call(method, params);
          } catch (error) {
            if (error instanceof Object && "why" in error) {
              throw Object.assign(new Error(String(error.why)), {
                code: "code" in error ? error.code : null,
                offline: false,
              });
            }
            throw error;
          }
        },
      });

    const listed = async (link: PhoneLink): Promise<string[]> => {
      const here = await link.call("aiSettings", phone.AiHere.installation);
      // oxlint-disable-next-line no-unsafe-type-assertion -- the app's own decoder made it
      return (here as Here).accounts.map((a) => `${a.name}: ${a.state}`);
    };

    beforeAll(async () => {
      phone = await fromPhone();
      root = path.join(mkdtempSync(path.join(tmpdir(), "pg-phone-")), "proof");
      mkdirSync(root);
      await prepareProof(root);
      const [alpha] = loadProof(root);
      if (alpha === undefined) {
        throw new Error("An installation is needed");
      }
      const pool = await startInstallation(alpha);
      claude = await fakeClaude(path.dirname(root), () => ({ text: "Noted." }));
      const plans = new PlanAccounts({
        confine: unconfined,
        dir: path.join(path.dirname(root), "accounts"),
        memoryMb: 512,
        processes: 64,
        programs: programs({ claude: () => claude.bin }),
      });
      await openAccounts(pool, plans);
      const ai = new PostgresAiConnections(pool, {
        changed: () => {},
        env: {},
        keys: aiKeys(
          Buffer.from(alpha.secrets.serverKey, "base64"),
          alpha.identity.id
        ),
        programs: plans,
      });
      await ai.load();
      const pages = new PostgresChatPages(pool, revocationsOf(alpha), {
        agents: { service: ai },
        installation: { name: "Pomar" },
        log: () => {},
      });
      serveAi(pages, ai);
      await pages.start();
      const http = createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const who = PEOPLE.get(
          req.headers.cookie?.replace(/^tucano=/u, "") ?? ""
        );
        if (who === undefined || !pages.handles(url.pathname)) {
          res.writeHead(401).end();
          return;
        }
        pages.handle(req, res, url, who);
      });
      origin = await listen(http);
      ends.push(async () => {
        await pages.stop();
        const closed = once(http, "close");
        http.close();
        http.closeAllConnections();
        await closed;
        claude.close();
        await pool.end();
      });
    }, 300_000);

    afterAll(async () => {
      // The lines first: the server they are on was opened before them.
      for (const end of ends.toReversed()) {
        // oxlint-disable-next-line no-await-in-loop -- one after the other
        await end();
      }
      if (existsSync(root)) {
        await cleanProof(root);
      }
    }, 120_000);

    it("answers the readings, which the line sends with no parameters", async () => {
      const [runs, joined] = [
        await line("owner-key"),
        await line("member-key"),
      ];
      const { AiHere } = phone;
      await expect(
        runs.link.call("aiSettings", AiHere.installation)
      ).resolves.toMatchObject({ accounts: [], reach: "installation" });
      await expect(
        joined.link.call("myAiAccounts", AiHere.own)
      ).resolves.toMatchObject({ accounts: [], reach: "own" });
      await expect(runs.link.call("aiOptions")).resolves.toMatchObject({
        accounts: [],
      });
      await expect(joined.link.call("aiSettings")).rejects.toHaveProperty(
        "why"
      );
    });

    it("connects a subscription with the code of the page, and tells the other lines", async () => {
      const { heard, link } = await line("owner-key");
      const desk = deskOn(link);
      await desk.connect("anthropic", "Claude");
      await expect.poll(() => desk.step.kind).toBe("waiting");
      expect(desk.step.url).toBe(PAGE);
      await desk.finish(` ${GOOD}phone `);
      expect(desk.step).toMatchObject({ kind: "connected" });
      await expect(listed(link)).resolves.toStrictEqual(["Claude: ready"]);
      await expect
        .poll(() => heard.some((news) => news.includes('{"kind":"ai"}')))
        .toBeTruthy();
      expect(heard.join("\n")).not.toContain(GOOD);
    });

    it("takes the next name when the first has an owner, and leaves nothing of a sign-in given up", async () => {
      const { link } = await line("owner-key");
      const desk = deskOn(link);
      await desk.connect("anthropic", "Claude");
      expect(desk.name).toBe("Claude 2");
      await expect.poll(() => desk.step.kind).toBe("waiting");
      await expect(listed(link)).resolves.toHaveLength(2);
      await desk.leave();
      await expect(listed(link)).resolves.toStrictEqual(["Claude: ready"]);
    });

    it("refuses who doesn't run the installation, in words for them", async () => {
      const { link } = await line("member-key");
      const desk = deskOn(link);
      await desk.connect("anthropic", "Claude");
      expect(desk.step.kind).toBe("refused");
      expect(desk.step.why).toMatch(/ /u);
    });
  }
);
