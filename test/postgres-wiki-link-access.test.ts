// A link's page is long in coming, and meanwhile its person may lose access or
// the team may leave its place out (src/core/postgres/wiki-sources.ts): then it
// is not opened. The readers wait as a server's do (document-reader.ts), and
// the site is the test's own. Only fabricated content. Run with POSTGRES_PROOF=1.
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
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

import { PostgresAdministration } from "../src/core/postgres/administration";
import { PostgresPeople } from "../src/core/postgres/people";
import { PostgresWikiSources } from "../src/core/postgres/wiki-sources";
import {
  linkReader,
  readersWaitOn,
  serverReadings,
} from "../src/server/document-reader";
import { turns } from "../src/server/opening-turns";
import type { PostgresMethod } from "../src/server/postgres-chat";
import { serveWikiSources } from "../src/server/postgres-wiki-sources";
import { L, setLang } from "../src/shared/lang";
import {
  cleanProof,
  connection,
  defaultRevocations,
  discardRevocations,
  FIXTURE,
  loadProof,
  prepareProof,
  startInstallation,
} from "./helpers/postgres-proof";

const { member, owner } = FIXTURE;
const MINUTE = 60_000;
let free = (): void => {};

// A server's readers, and a site whose page comes when the test says so.
const slowSite = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pg-wiki-link-"));
  const entry = path.join(dir, "reader.mjs");
  const came = path.join(dir, "came");
  const log = path.join(dir, "steps");
  appendFileSync(log, "");
  // Says what it does, and which process it is.
  writeFileSync(
    entry,
    `import { appendFileSync, existsSync } from "node:fs";
const note = (step) => appendFileSync(${JSON.stringify(log)}, step + " " + process.pid + "\\n");
process.once("message", () => {
  note("asked");
  const look = setInterval(() => {
    if (!existsSync(${JSON.stringify(came)})) return;
    clearInterval(look);
    process.once("message", () => { note("opened"); process.send({ title: "Page", text: "Its words" }); });
    process.send("fetched");
  }, 20);
});
process.once("disconnect", () => process.exit());
`
  );
  free = readersWaitOn(
    serverReadings(turns(2), {
      downloads: turns(1),
      room: () => true,
      turnMs: MINUTE,
      waitMs: 20_000,
    })
  );
  const lines = (): string[] =>
    readFileSync(log, "utf-8").split("\n").slice(0, -1);
  const steps = (): string[] =>
    lines().map((line) => line.replace(/ .*$/u, ""));
  return {
    // Whether the process of the first step is there.
    alive: (): boolean => {
      try {
        return process.kill(Number(lines()[0]?.replace(/^.* /u, "")), 0);
      } catch {
        return false;
      }
    },
    // Resolves once so many readers asked for their page.
    asked: async (times: number): Promise<void> => {
      await vi.waitUntil(() => steps().length === times, { timeout: 20_000 });
    },
    come: (): void => {
      writeFileSync(came, "");
    },
    read: linkReader(entry),
    steps,
  };
};

// Why it was not saved.
const refusalOf = async (added: Promise<unknown>): Promise<unknown> => {
  try {
    await added;
    return "saved";
  } catch (error) {
    return error;
  }
};

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "a wiki link whose page is long in coming, on PostgreSQL",
  () => {
    let root = "";
    let pool: Pool;
    let sql: Pool;
    let wiki: PostgresWikiSources;
    let admin: PostgresAdministration;

    const joins = async (name: string): Promise<string> => {
      const { code } = await admin.createInvite(owner, { role: "member" });
      const made = await new PostgresPeople(pool).join(code, name);
      if ("error" in made) {
        throw new Error(made.error);
      }
      return made.person.id;
    };

    beforeAll(async () => {
      setLang("en");
      root = mkdtempSync(path.join(tmpdir(), "pg-wiki-link-access-"));
      await prepareProof(root);
      const [alpha] = loadProof(root);
      if (alpha === undefined) {
        throw new Error("No installation");
      }
      pool = await startInstallation(alpha);
      sql = new Pool(connection(alpha, "admin"));
      wiki = new PostgresWikiSources(pool);
      admin = new PostgresAdministration(pool);
    }, 300_000);

    afterEach(async () => {
      free();
      await sql.query("DELETE FROM allowed_destinations");
    });

    afterAll(async () => {
      await Promise.all([pool?.end(), sql?.end()]);
      await cleanProof(root);
      discardRevocations(defaultRevocations(root));
    }, 120_000);

    it.each<{
      change: (who: string) => Promise<unknown>;
      // Nobody takes a name twice.
      name: string;
      says: () => string;
      whose: string;
    }>([
      {
        change: async (who) => await admin.removePerson(owner, who),
        name: "Ana",
        says: () => L("core.postgresTasks.notAllowed"),
        whose: "whose person was removed",
      },
      {
        change: async (who) => {
          await admin.suspendPerson(owner, who);
          await admin.reactivatePerson(owner, who);
        },
        name: "Bia",
        says: () => L("core.postgresTasks.notAllowed"),
        whose: "whose person was suspended, though back since",
      },
      {
        change: async () =>
          await sql.query(
            `INSERT INTO allowed_destinations (restricted, domains, revision) VALUES (true, '["other.example"]', 5)`
          ),
        name: "Caio",
        says: () => L("core.destinations.blocked", { place: "example.com" }),
        whose: "whose place the team left out",
      },
    ])(
      "is not opened when it is one $whose",
      async ({ change, name, says }) => {
        const who = await joins(name);
        const before = await wiki.list(owner);
        const site = slowSite();
        const store = new PostgresWikiSources(pool, { readLink: site.read });
        const told = refusalOf(
          store.addLink(who, { url: "https://example.com/slow" })
        );
        await site.asked(1);
        await change(who);
        site.come();
        await expect(told).resolves.toMatchObject({ message: says() });
        expect(site.steps()).toStrictEqual(["asked"]);
        expect(site.alive()).toBeFalsy();
        await expect(wiki.list(owner)).resolves.toStrictEqual(before);
      },
      MINUTE
    );

    it(
      "stops for whoever loses access, at once, and goes on for everyone else",
      async () => {
        const gone = await joins("Davi");
        const site = slowSite();
        const methods = new Map<string, PostgresMethod>();
        const heard: (() => void)[] = [];
        const moved = (): void => {
          for (const hear of heard) {
            hear();
          }
        };
        serveWikiSources(
          {
            onAccess: (fn) => {
              heard.push(fn);
            },
            register: (method, answer) => {
              methods.set(method, answer);
            },
            tell: () => {},
          },
          pool,
          { readLink: site.read }
        );
        const add = async (id: string): Promise<unknown> =>
          await methods.get("wikiAddLink")?.({
            now: 5,
            params: { url: `https://example.com/${id}` },
            person: { about: "", id, name: "Someone", role: "member" },
          });
        const refused = refusalOf(add(gone));
        await site.asked(1);
        const kept = add(member);
        // What changed was not theirs.
        moved();
        await admin.removePerson(owner, gone);
        expect(site.alive()).toBeTruthy();
        moved();
        await expect(refused).resolves.toMatchObject({
          message: L("core.postgresTasks.notAllowed"),
        });
        expect(site.alive()).toBeFalsy();
        // Its place went to the next one, though its site never answered.
        await site.asked(2);
        site.come();
        await expect(kept).resolves.toMatchObject({
          kind: "link",
          title: "Page",
        });
        expect(site.steps()).toStrictEqual(["asked", "asked", "opened"]);
      },
      MINUTE
    );
  }
);
