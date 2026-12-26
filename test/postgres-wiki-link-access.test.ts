// A link's page is long in coming, and meanwhile its person may lose access or
// the team may leave its place out (src/core/postgres/wiki-sources.ts): then it
// is not opened, or not saved. Or the server stops, and it is let go of. The readers wait as a server's do
// (document-reader.ts), and the site is the test's own. Only fabricated content. Run with POSTGRES_PROOF=1.
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";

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
import { WIKI_LOCK } from "../src/core/postgres/wiki";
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
const SLOW = "https://example.com/slow";
const MINUTE = 60_000;
let free = (): void => {};

// A server's readers, and a site whose page comes when the test says so.
const slowSite = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pg-wiki-link-"));
  const entry = path.join(dir, "reader.mjs");
  const came = path.join(dir, "came");
  const read = path.join(dir, "read");
  const log = path.join(dir, "steps");
  appendFileSync(log, "");
  // Says what it does, and which process it is. "to" in the address is where its site leads it, which it follows as far
  // as the list it was given lets it, and with "slow" its page is long in being opened too.
  writeFileSync(
    entry,
    `import { appendFileSync, existsSync } from "node:fs";
const note = (step) => appendFileSync(${JSON.stringify(log)}, step + " " + process.pid + "\\n");
const once = (file, go) => {
  const look = setInterval(() => {
    if (!existsSync(file)) return;
    clearInterval(look);
    go();
  }, 20);
};
process.once("message", ({ destinations, url }) => {
  note("asked");
  const { origin, searchParams } = new URL(url);
  const to = searchParams.get("to");
  if (to && destinations.restricted && !destinations.domains.includes(to)) return process.send({ blocked: to });
  if (to) note("led");
  const page = { title: "Page", text: "Its words", led: to ? [origin, "https://" + to] : [origin] };
  once(${JSON.stringify(came)}, () => {
    process.once("message", () => { note("opened"); once(searchParams.has("slow") ? ${JSON.stringify(read)} : ${JSON.stringify(came)}, () => process.send(page)); });
    process.send("fetched");
  });
});
process.once("disconnect", () => process.exit());
`
  );
  const downloads = turns(1);
  free = readersWaitOn(
    serverReadings(turns(2), {
      downloads,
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
    // Resolves once this person's link stands in line to be downloaded.
    inLine: async (who: string): Promise<void> => {
      await vi.waitUntil(() => downloads.waits(who), { timeout: 20_000 });
    },
    // The page that is long in being opened is read.
    opened: (): void => {
      writeFileSync(read, "");
    },
    read: linkReader(entry),
    steps,
  };
};

// What it comes to, unless it takes nearly as long as a reader may.
const soon = async (told: Promise<unknown>): Promise<unknown> =>
  await Promise.race([told, wait(10_000).then(() => "still waits")]);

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

    // The team lets its agents reach these places and no other.
    const allow = async (...domains: string[]): Promise<void> => {
      await sql.query(
        `INSERT INTO allowed_destinations (restricted, domains, revision) VALUES (true, $1, 1)
         ON CONFLICT (singleton) DO UPDATE SET domains = $1, revision = allowed_destinations.revision + 1`,
        [JSON.stringify(domains)]
      );
    };

    // Where the history says this person's links were stopped.
    const refusedAt = async (who: string): Promise<unknown[]> => {
      const { rows } = await sql.query<{ place: string }>(
        "SELECT detail::json ->> 'destination' AS place FROM activity WHERE kind = 'destination.refused' AND target = 'wiki' AND person_id = $1",
        [who]
      );
      return rows.map(({ place }) => place);
    };

    // The wiki of a server with this site's readers, and `moved`, which tells it that who may be here changed.
    // `stop`: the server stops.
    const serving = (site: ReturnType<typeof slowSite>) => {
      const stopped = new AbortController();
      const methods = new Map<string, PostgresMethod>();
      const heard: (() => void)[] = [];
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
      return {
        add: async (id: string, url = SLOW): Promise<unknown> =>
          await methods.get("wikiAddLink")?.({
            now: 5,
            params: { url },
            person: { about: "", id, name: "Someone", role: "member" },
            stopped: stopped.signal,
          }),
        moved: (): void => {
          for (const hear of heard) {
            hear();
          }
        },
        stop: (): void => {
          stopped.abort();
        },
      };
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
        change: async () => {
          await allow("other.example");
        },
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
        const told = refusalOf(store.addLink(who, { url: SLOW }));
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
        const { add, moved } = serving(site);
        const refused = refusalOf(add(gone));
        await site.asked(1);
        const kept = add(member);
        // What changed was not theirs.
        moved();
        await admin.removePerson(owner, gone);
        expect(site.alive()).toBeTruthy();
        moved();
        await expect(soon(refused)).resolves.toMatchObject({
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

    it.each([
      { name: "Eva", told: true, when: "at once" },
      {
        name: "Fabio",
        told: false,
        when: "at its turn, though nobody said so",
      },
    ])(
      "asks nothing of the site of someone who lost access while it stood in line, and leaves it $when",
      async ({ name, told }) => {
        const gone = await joins(name);
        const site = slowSite();
        const { add, moved } = serving(site);
        const kept = add(member);
        await site.asked(1);
        const refused = refusalOf(add(gone));
        await site.inLine(gone);
        await admin.removePerson(owner, gone);
        if (told) {
          moved();
        } else {
          site.come();
        }
        await expect(soon(refused)).resolves.toMatchObject({
          message: L("core.postgresTasks.notAllowed"),
        });
        site.come();
        await expect(kept).resolves.toMatchObject({ kind: "link" });
        expect(site.steps()).toStrictEqual(["asked", "opened"]);
      },
      MINUTE
    );

    it(
      "stops for whoever loses access while it is opened, and saves nothing",
      async () => {
        const gone = await joins("Gil");
        const before = await wiki.list(owner);
        const site = slowSite();
        const { add, moved } = serving(site);
        const refused = refusalOf(add(gone, `${SLOW}?slow`));
        site.come();
        await site.asked(2);
        expect(site.steps()).toStrictEqual(["asked", "opened"]);
        await admin.removePerson(owner, gone);
        expect(site.alive()).toBeTruthy();
        moved();
        await expect(soon(refused)).resolves.toMatchObject({
          message: L("core.postgresTasks.notAllowed"),
        });
        expect(site.alive()).toBeFalsy();
        await expect(wiki.list(owner)).resolves.toStrictEqual(before);
      },
      MINUTE
    );

    it(
      "is led nowhere the team left out while it stood in line",
      async () => {
        const who = await joins("Hugo");
        await allow("example.com", "second.example");
        const site = slowSite();
        const { add } = serving(site);
        const first = add(member);
        await site.asked(1);
        const told = refusalOf(add(who, `${SLOW}?to=second.example`));
        await site.inLine(who);
        await allow("example.com");
        site.come();
        await expect(told).resolves.toMatchObject({
          message: L("core.destinations.blocked", { place: "second.example" }),
        });
        await first;
        // It asked its own site, and never went where that led.
        expect(site.steps().toSorted()).toStrictEqual([
          "asked",
          "asked",
          "opened",
        ]);
        await expect(refusedAt(who)).resolves.toStrictEqual(["second.example"]);
      },
      MINUTE
    );

    it.each([
      { left: "example.com", name: "Iara", what: "its own place" },
      { left: "second.example", name: "Joel", what: "where it was led" },
    ])(
      "is not saved when the team leaves out $what while it is opened",
      async ({ left, name }) => {
        const places = ["example.com", "second.example"];
        const who = await joins(name);
        await allow(...places);
        const before = await wiki.list(owner);
        const site = slowSite();
        const { add } = serving(site);
        const link = `${SLOW}?slow&to=second.example`;
        const told = refusalOf(add(who, link));
        site.come();
        await site.asked(3);
        expect(site.steps()).toStrictEqual(["asked", "led", "opened"]);
        await allow(...places.filter((place) => place !== left));
        site.opened();
        await expect(told).resolves.toMatchObject({
          message: L("core.destinations.blocked", { place: left }),
        });
        await expect(wiki.list(owner)).resolves.toStrictEqual(before);
        await expect(refusedAt(who)).resolves.toStrictEqual([left]);
        // With both of them back it is saved.
        await allow(...places);
        await expect(add(who, link)).resolves.toMatchObject({ kind: "link" });
      },
      MINUTE
    );

    it(
      "is let go of when the server stops, in line or downloading, and its person is told so",
      async () => {
        const second = await joins("Karen");
        const before = await wiki.list(owner);
        const site = slowSite();
        const { add, stop } = serving(site);
        const downloading = refusalOf(add(member));
        await site.asked(1);
        const inLine = refusalOf(add(second));
        await site.inLine(second);
        stop();
        const told = {
          message: L("core.postgresWiki.linkCutShort"),
          name: "Refusal",
        };
        await expect(soon(downloading)).resolves.toMatchObject(told);
        await expect(soon(inLine)).resolves.toMatchObject(told);
        expect(site.alive()).toBeFalsy();
        // Those that come now are told the same, and no site is asked. A server that stops has taken back what its
        // readers wait on: without that they are two at once, and a third would hear that they are busy.
        free();
        const late = await Promise.all(
          [member, second, owner].map(async (id) => await refusalOf(add(id)))
        );
        expect(late).toMatchObject([told, told, told]);
        expect(site.steps()).toStrictEqual(["asked"]);
        await expect(wiki.list(owner)).resolves.toStrictEqual(before);
      },
      MINUTE
    );

    it(
      "is let go of when the server stops while it is opened, and not saved",
      async () => {
        const before = await wiki.list(owner);
        const site = slowSite();
        const { add, stop } = serving(site);
        const told = refusalOf(add(member, `${SLOW}?slow`));
        site.come();
        await site.asked(2);
        expect(site.steps()).toStrictEqual(["asked", "opened"]);
        stop();
        await expect(soon(told)).resolves.toMatchObject({
          message: L("core.postgresWiki.linkCutShort"),
        });
        expect(site.alive()).toBeFalsy();
        await expect(wiki.list(owner)).resolves.toStrictEqual(before);
      },
      MINUTE
    );

    it(
      "is saved when the server stops after it was read",
      async () => {
        const site = slowSite();
        const { add, stop } = serving(site);
        // Whoever saves waits here, with the page already read.
        const holder = await sql.connect();
        try {
          await holder.query("SELECT pg_advisory_lock($1)", [WIKI_LOCK]);
          const saved = add(member, `${SLOW}?saved`);
          site.come();
          await vi.waitUntil(
            async () => {
              const { rowCount } = await sql.query(
                "SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = $1 AND NOT granted",
                [WIKI_LOCK]
              );
              return rowCount === 1;
            },
            { timeout: 20_000 }
          );
          stop();
          await holder.query("SELECT pg_advisory_unlock($1)", [WIKI_LOCK]);
          await expect(soon(saved)).resolves.toMatchObject({
            kind: "link",
            title: "Page",
          });
        } finally {
          holder.release(true);
        }
        const kept = await wiki.list(owner);
        expect(kept.map(({ origin }) => origin)).toContainEqual({
          url: `${SLOW}?saved`,
        });
      },
      MINUTE
    );

    it(
      "is not said to be at fault when the server could not ask whether it may be read",
      async () => {
        const site = slowSite();
        const { add } = serving(site);
        const told = refusalOf(add(member));
        await site.asked(1);
        const lost = new Error("no connection");
        vi.spyOn(pool, "connect").mockImplementationOnce(() => {
          throw lost;
        });
        site.come();
        // Not a refusal: the page hears the plain "try again" (PostgresChatPages.said).
        await expect(told).resolves.toBe(lost);
        await expect(add(member)).resolves.toMatchObject({ kind: "link" });
      },
      MINUTE
    );
  }
);
