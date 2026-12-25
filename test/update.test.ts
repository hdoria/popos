// ops/update.ts without Docker: a made-up one stands in, with the databases, the
// servers and the site that the proxy serves. The SQL itself runs on a real
// PostgreSQL in test/postgres-update.test.ts, and the whole command on a real
// Docker in test/new-client-docker.test.ts.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, test, vi } from "vitest";

import { runBackup } from "../ops/backup";
import {
  checkRoot,
  closedText,
  identityText,
  layoutOf,
  networkName,
  newIdentity,
  readEnv,
  setEnv,
  siteText,
  VOLUMES,
  volumeName,
} from "../ops/installation";
import { newClient, UsageError } from "../ops/new-client";
import type { Docker } from "../ops/new-client";
import {
  COPIED,
  FORGET,
  IS_ASIDE,
  LEAVE,
  parseOptions,
  PUT_BACK,
  SET_ASIDE,
  update,
} from "../ops/update";
import type { Deps } from "../ops/update";

// A disk that some of what is written doesn't reach.
const disk = vi.hoisted(() => ({
  fails: (_: string): boolean => false,
  opened: new Map<number, string>(),
}));
vi.mock(import("node:fs"), async (original) => {
  const fs = await original();
  return {
    ...fs,
    fsyncSync: (fd) => {
      if (disk.fails(disk.opened.get(fd) ?? "")) {
        throw new Error("ENOSPC: no space left on device, fsync");
      }
      fs.fsyncSync(fd);
    },
    openSync: (file, flags, mode) => {
      const fd = fs.openSync(file, flags, mode);
      disk.opened.set(fd, String(file));
      return fd;
    },
    renameSync: (from, to) => {
      if (disk.fails(String(to))) {
        throw new Error("EIO: i/o error, rename");
      }
      fs.renameSync(from, to);
    },
  };
});

const OLD = "popos-server:1.0.0-aaaaaaaaaaaa";
const NEW = "popos-server:1.1.0-bbbbbbbbbbbb";
const POSTGRES = "postgres:18.7-trixie@sha256:768da55b";
const GIGABYTE = 1_000_000_000;

// The mark after which nobody goes back, while it is written.
const isLetIn = (file: string): boolean =>
  path.basename(file).startsWith(".update.json.") &&
  readFileSync(file, "utf-8").includes('"open"');

describe("what update accepts", () => {
  it("takes installations by name, or all of them, and never both", () => {
    expect(
      parseOptions(["acme", "globex", "--image", NEW, "--wait", "5"])
    ).toMatchObject({
      all: false,
      image: NEW,
      slugs: ["acme", "globex"],
      waitSeconds: 5,
    });
    expect(parseOptions(["--all"])).toMatchObject({ all: true, slugs: [] });
    expect(() => parseOptions(["../acme"])).toThrow(/slug/u);
  });

  it.each([
    [[]],
    [["acme", "--all"]],
    [["acme", "--force"]],
    [["acme", "--wait", "soon"]],
    [["acme", "--wait", "-1"]],
    [["acme", "--image", "--privileged"]],
  ])("refuses %j and shows how to use it", (args) => {
    expect(() => parseOptions(args)).toThrow(UsageError);
  });
});

test("a closed site stays this installation's, says why, and passes nothing on", () => {
  const closed = closedText("chat.acme.com", "public", "pt");
  // new-client reads whose domain it is from the first line.
  expect(closed.startsWith("chat.acme.com {")).toBeTruthy();
  expect(closed).toContain(" 503");
  expect(closed).toContain("Em atualização");
  expect(closed).not.toContain("reverse_proxy");
  expect(closed).not.toContain("tls");
  expect(closedText("chat.acme.com", "internal", "en")).toContain(
    "tls internal"
  );
  expect(closedText("chat.acme.com", "internal", "en")).toContain("Updating");
});

// psql runs what it has when its input ends, with or without the semicolon.
test.each(
  [...new Set([...FORGET, ...SET_ASIDE, ...PUT_BACK, ...LEAVE])].filter(
    (statement) => statement.startsWith("DROP")
  )
)("cut short anywhere, %s never names the database in use", (statement) => {
  const names = Array.from(
    statement,
    (_, end) =>
      /^DROP DATABASE (?:IF EXISTS )?(?<name>"\w+"|\w+)/u.exec(
        statement.slice(0, end + 1)
      )?.groups?.name
  );
  expect(names).not.toContain("popos");
  expect(names.at(-1)).toMatch(/^"popos_(?:before|failed)"$/u);
});

// The command is for Linux and macOS.
describe.skipIf(process.platform === "win32")("update on a Docker host", () => {
  // How a version behaves once it started. All bring migrations but OLD.
  type Way = "works" | "unhealthy" | "falls" | "another brand";
  interface Host {
    // What each database holds, and whether anyone can connect.
    databases: Map<string, { holds: string[]; open: boolean }>;
    // The containers on the installation's own network, when there is one.
    network: ("server" | "proxy")[] | undefined;
    // Answers under way when it is asked.
    replies: number[];
    server: { image: string; state: string } | undefined;
    // What the proxy serves since its last reload.
    site: string;
  }

  let base = "";
  let root = "";
  let hosts: Map<string, Host>;
  let ways: Map<string, Way>;
  let images: Set<string>;
  let calls: string[] = [];
  let said: string[] = [];
  let bytes = 5000;
  let free = 100 * GIGABYTE;
  let postgres = POSTGRES;
  // Whether the registry that images come from answers.
  let online = true;
  let clock = 0;
  // The last call that does anything, as if the run had been killed there: with
  // `after`, the call did its work and the run never heard of it.
  let killAt = { after: false, call: Infinity };
  let failing: RegExp | undefined;
  // The last statement that PostgreSQL ends before it stops, and one that it
  // refuses.
  let lastStatement: string | undefined;
  let refused: string | undefined;
  // Whether what it says gets here.
  let heard = true;
  let backups: string[] = [];
  let backup: Deps["backup"];
  let siteSays: string | undefined;
  let stop: AbortController;

  const layout = (slug: string): ReturnType<typeof layoutOf> =>
    layoutOf(checkRoot(root), slug);
  const host = (slug: string): Host => {
    const found = hosts.get(slug);
    if (!found) {
      throw new Error(`no ${slug}`);
    }
    return found;
  };
  const holds = (slug: string): string[] =>
    host(slug).databases.get("popos")?.holds ?? [];
  const isOpen = (slug: string): boolean =>
    host(slug).site.includes("reverse_proxy");

  const startServer = (slug: string): void => {
    const it_ = host(slug);
    const image = readEnv(layout(slug).settings).POPOS_IMAGE ?? "";
    const popos = it_.databases.get("popos");
    if (!images.has(image)) {
      throw new Error(`no such image: ${image}`);
    }
    if (popos?.open !== true) {
      it_.server = { image, state: "0 unhealthy" };
      throw new Error("the database takes no connections");
    }
    const migrated = popos.holds.some((what) => what.startsWith("migrated"));
    if (image !== OLD && !popos.holds.includes(`migrated by ${image}`)) {
      popos.holds.push(`migrated by ${image}`);
    }
    const way = ways.get(image) ?? "works";
    // An older version refuses a database with migrations it doesn't have.
    if (way === "unhealthy" || (image === OLD && migrated)) {
      it_.server = { image, state: "0 unhealthy" };
      throw new Error("container popos-server-1 is unhealthy");
    }
    it_.server = { image, state: way === "falls" ? "2 starting" : "0 healthy" };
  };

  const alter = (databases: Host["databases"], statement: string): void => {
    const {
      kind,
      name = "",
      rest = "",
    } = /^(?<kind>ALTER|CREATE|DROP) DATABASE (?:IF EXISTS )?(?<quote>"?)(?<name>\w+)\k<quote>(?<rest>.*)$/u.exec(
      statement
    )?.groups ?? {};
    const found = databases.get(name);
    if (kind === "DROP") {
      databases.delete(name);
    } else if (kind === "CREATE") {
      const from = databases.get("popos")?.holds ?? [];
      databases.set(name, { holds: [...from], open: false });
    } else if (kind === "ALTER") {
      const to = /^ RENAME TO (?<to>\w+);$/u.exec(rest)?.groups?.to;
      if (!found || (to !== undefined && databases.has(to))) {
        throw new Error(`cannot do: ${statement}`);
      }
      if (to === undefined) {
        found.open = rest.includes("true");
      } else {
        databases.delete(name);
        databases.set(to, found);
      }
    }
  };

  const sql = (slug: string, text: string): string => {
    const { databases, replies } = host(slug);
    for (const statement of text.split("\n")) {
      if (statement === refused) {
        throw new Error("PostgreSQL refused it");
      }
      alter(databases, statement);
      if (statement === lastStatement) {
        throw new Error("the database stopped");
      }
    }
    if (!heard) {
      return "";
    }
    if (text.includes(IS_ASIDE)) {
      return databases.has("popos_before") ? "1" : "0";
    }
    if (text.includes(`SELECT '${COPIED}';`)) {
      return `t\n${COPIED}`;
    }
    if (text.includes("pg_database_size")) {
      return String(bytes);
    }
    if (text.includes("server_version_num")) {
      return "180007";
    }
    if (text.includes("agent_replies")) {
      return String(replies.length > 1 ? replies.shift() : (replies[0] ?? 0));
    }
    return "";
  };

  const pull = (image: string): void => {
    if (!online) {
      throw new Error("no route to the registry");
    }
    images.add(image);
  };

  // What `docker compose --file compose.yaml` does for one installation.
  const compose = (slug: string, args: string[], input: string): string => {
    const it_ = host(slug);
    const last = args.at(-1);
    if (args[0] === "stop" && it_.server) {
      it_.server.state = "stopped";
    }
    // Compose brings what is missing by itself, before it starts anything.
    if (args[0] === "up" && !images.has(postgres)) {
      pull(postgres);
    }
    if (args[0] === "up" && last === "server") {
      startServer(slug);
    }
    if (args[0] === "ps") {
      return it_.server ? `${slug}-server` : "";
    }
    if (args.includes("--images")) {
      return `${NEW}\n${postgres}`;
    }
    if (args.includes("df")) {
      return `Filesystem 1024-blocks Used Available Capacity Mounted\n/dev/x 1 1 ${free / 1024} 1% /`;
    }
    return args.includes("psql") ? sql(slug, input) : "";
  };

  const proxy = (args: string[]): string => {
    if (args.includes("reload")) {
      for (const [slug, it_] of hosts) {
        const wasOpen = isOpen(slug);
        it_.site = readFileSync(layout(slug).site, "utf-8");
        // As soon as anyone is let in, someone writes.
        if (!wasOpen && isOpen(slug)) {
          const wrote = it_.server?.state === "0 healthy" ? "said" : "lost";
          holds(slug).push(`${wrote} on ${it_.server?.image}`);
        }
      }
    }
    if (args.includes("wget")) {
      const slug = /popos-(?<slug>.*):7337/u.exec(args.at(-1) ?? "")?.groups
        ?.slug;
      const image = host(slug ?? "").server?.image ?? "";
      return JSON.stringify({
        name: ways.get(image) === "another brand" ? "Other" : "Acme Works",
      });
    }
    return "";
  };

  const listed = (args: string[]): string | undefined => {
    const line = args.join(" ");
    if (args[0] === "version") {
      return "29.5.2 29.5.2";
    }
    if (line.startsWith("compose version")) {
      return "5.8.1";
    }
    if (line.startsWith("volume ls")) {
      return [...hosts.keys()]
        .flatMap((slug) => {
          const id = readEnv(layout(slug).identity).TUCANO_INSTALLATION_ID;
          return VOLUMES.map((v) => `${volumeName(slug, v)}\t${id}`);
        })
        .join("\n");
    }
    if (line.startsWith("network ls")) {
      return [...hosts.keys()]
        .filter((slug) => host(slug).network)
        .map((slug) => {
          const id = readEnv(layout(slug).identity).TUCANO_INSTALLATION_ID;
          return `${networkName(slug)}\tn-${slug}\t${id}`;
        })
        .join("\n");
    }
    // The containers of a Compose service, and the networks of one of them.
    if (line.startsWith("ps --all --no-trunc")) {
      const project = /project=popos-(?<name>\S+)/u.exec(line)?.groups?.name;
      return `${project === "proxy" ? "the-proxy" : `${project}-server`} running`;
    }
    if (line.startsWith("inspect --format {{range $name")) {
      const id = args.at(-1);
      return [...hosts]
        .flatMap(([slug, { network }]) =>
          (network ?? [])
            .map((who) => (who === "proxy" ? "the-proxy" : `${slug}-server`))
            .filter((on) => on === id)
            .map(() => `${networkName(slug)}\tn-${slug}`)
        )
        .join("\n");
    }
    if (line.startsWith("image ls")) {
      return [...images].join("\n");
    }
    if (line.startsWith("image inspect")) {
      if (!images.has(args.at(-1) ?? "")) {
        throw new Error("no such image");
      }
      return "sha256:1";
    }
    return undefined;
  };

  const answer = (args: string[], input: string): string => {
    const found = listed(args);
    if (found !== undefined) {
      return found;
    }
    if (args[0] === "pull") {
      pull(args.at(-1) ?? "");
    }
    if (args[0] === "inspect") {
      const slug = args.at(-1)?.replace(/-server$/u, "") ?? "";
      return hosts.get(slug)?.server?.state ?? "";
    }
    const file = args.indexOf("--file");
    if (args[0] !== "compose" || file === -1) {
      return "";
    }
    const rest = args.slice(file + 2);
    if (args[file + 1]?.endsWith("proxy.yaml") === true) {
      return proxy(rest);
    }
    const env = args[args.indexOf("--env-file") + 1] ?? "";
    return compose(path.basename(path.dirname(env)), rest, input);
  };

  const docker =
    (signal?: AbortSignal): Docker =>
    async (args, { input = "" } = {}) => {
      const line = args.join(" ");
      calls.push(line);
      await Promise.resolve();
      if (calls.length > killAt.call || (signal?.aborted ?? false)) {
        throw new Error("killed");
      }
      if (failing?.test(line) === true) {
        throw new Error("it failed");
      }
      const answered = answer(args, input);
      if (calls.length === killAt.call && killAt.after) {
        throw new Error("killed");
      }
      return answered;
    };

  const install = (slug: string): void => {
    const at = layout(slug);
    mkdirSync(at.dir, { recursive: true });
    writeFileSync(at.identity, identityText(newIdentity(slug)));
    writeFileSync(at.password, "x");
    writeFileSync(
      at.settings,
      setEnv("", {
        POPOS_BRAND_DIR: path.join(base, "brand"),
        POPOS_DOMAIN: `${slug}.example.com`,
        POPOS_IMAGE: OLD,
        POPOS_INSTALLED: "yes",
        POPOS_LOCALE: "en",
        POPOS_SLUG: slug,
        POPOS_URL: `https://${slug}.example.com`,
      })
    );
    const site = siteText(slug, `${slug}.example.com`, "public");
    writeFileSync(at.site, site);
    hosts.set(slug, {
      databases: new Map([["popos", { holds: ["history"], open: true }]]),
      network: ["server", "proxy"],
      replies: [0],
      server: { image: OLD, state: "0 healthy" },
      site,
    });
  };

  const deps = (): Deps => ({
    backup,
    docker,
    logs: async (container) => await Promise.resolve(`why ${container} fell`),
    lookMs: 0,
    now: () => (clock += 1000),
    say: (line) => {
      said.push(line);
    },
    settleMs: 0,
    signal: stop.signal,
    site: async () => await Promise.resolve(siteSays),
  });
  const run = async (...args: string[]): Promise<boolean> =>
    await update(
      parseOptions([...args, "--image", NEW, "--root", root]),
      deps()
    );

  // Everything as it was before anyone asked for another version.
  const untouched = (slug: string): void => {
    expect(host(slug).server).toStrictEqual({ image: OLD, state: "0 healthy" });
    expect(readEnv(layout(slug).settings).POPOS_IMAGE).toBe(OLD);
    expect(existsSync(layout(slug).update)).toBeFalsy();
    expect([...host(slug).databases.keys()]).toStrictEqual(["popos"]);
    expect(isOpen(slug)).toBeTruthy();
  };

  beforeEach(() => {
    base = mkdtempSync(path.join(tmpdir(), "update-"));
    root = path.join(base, "installations");
    const brand = path.join(base, "brand");
    mkdirSync(brand);
    writeFileSync(
      path.join(brand, "brand.json"),
      JSON.stringify({ name: "Acme Works" })
    );
    chmodSync(brand, 0o755);
    chmodSync(path.join(brand, "brand.json"), 0o644);
    mkdirSync(path.join(root, "_proxy", "conf", "sites"), { recursive: true });
    writeFileSync(path.join(root, "_proxy", "settings.env"), "");
    hosts = new Map();
    ways = new Map();
    images = new Set([OLD, POSTGRES]);
    calls = [];
    said = [];
    bytes = 5000;
    free = 100 * GIGABYTE;
    postgres = POSTGRES;
    online = true;
    clock = 0;
    killAt = { after: false, call: Infinity };
    failing = undefined;
    lastStatement = undefined;
    refused = undefined;
    heard = true;
    disk.fails = () => false;
    backups = [];
    backup = async (slug) => await Promise.resolve(backups.push(slug) > 0);
    siteSays = undefined;
    stop = new AbortController();
    install("acme");
  });

  afterEach(() => {
    rmSync(base, { force: true, recursive: true });
  });

  it("moves to the new version, with everything that was written", async () => {
    await expect(run("acme")).resolves.toBeTruthy();
    expect(host("acme").server).toStrictEqual({
      image: NEW,
      state: "0 healthy",
    });
    expect(holds("acme")).toStrictEqual([
      "history",
      `migrated by ${NEW}`,
      `said on ${NEW}`,
    ]);
    expect([...host("acme").databases.keys()]).toStrictEqual(["popos"]);
    expect(existsSync(layout("acme").update)).toBeFalsy();
    expect(said.join("\n")).toContain("now on 1.1.0-bbbbbbbbbbbb");
    // Again: nothing to do.
    calls = [];
    await expect(run("acme")).resolves.toBeTruthy();
    expect(calls.join("\n")).not.toMatch(/ stop | up |psql/u);
    expect(said.at(-1)).toBe("acme: already on 1.1.0-bbbbbbbbbbbb");
  });

  it("lets nobody in between the copy of the database and the answer of the new version", async () => {
    await run("acme");
    const at = (what: RegExp): number =>
      calls.findIndex((line) => what.test(line));
    const reloads = calls.flatMap((line, i) =>
      line.includes(" reload ") ? [i] : []
    );
    expect(reloads).toHaveLength(2);
    const [closed = 0, opened = 0] = reloads;
    expect(at(/^pull /u)).toBeGreaterThan(-1);
    expect(at(/^pull /u)).toBeLessThan(closed);
    expect(closed).toBeLessThan(at(/ stop server$/u));
    expect(at(/ stop server$/u)).toBeLessThan(at(/ up .* server$/u));
    const asked = calls.findLastIndex((line) => / wget /u.test(line));
    expect(at(/ up .* server$/u)).toBeLessThan(asked);
    expect(asked).toBeLessThan(opened);
  });

  it.each<[Way, string]>([
    ["unhealthy", "is unhealthy"],
    ["falls", "did not stay up (2 starting)"],
    ["another brand", "answered with another brand"],
  ])(
    "goes back by itself from a version that is %s, and nothing is lost",
    async (way, why) => {
      ways.set(NEW, way);
      await expect(run("acme")).resolves.toBeFalsy();
      untouched("acme");
      expect(holds("acme")).toStrictEqual(["history", `said on ${OLD}`]);
      expect(said.join("\n")).toContain(why);
      expect(said.join("\n")).toContain("nothing that someone wrote is lost");
      const log = layout("acme").updateLog;
      expect(readFileSync(log, "utf-8")).toBe("why acme-server fell");
      expect(statSync(log).mode % 0o1000).toBe(0o600);
      expect(said.at(-1)).toContain(log);
    }
  );

  it.each<[string, () => Partial<Deps>]>([
    [
      "Docker can't read it",
      () => ({
        logs: async () => await Promise.reject(new Error("a damaged log")),
      }),
    ],
    [
      "there is no room for it",
      () => {
        // Stands in for a disk that takes no file.
        mkdirSync(layout("acme").updateLog);
        return {};
      },
    ],
  ])("goes back without what the server said when %s", async (_, breaks) => {
    ways.set(NEW, "unhealthy");
    await expect(
      update(parseOptions(["acme", "--image", NEW, "--root", root]), {
        ...deps(),
        ...breaks(),
      })
    ).resolves.toBeFalsy();
    untouched("acme");
    expect(holds("acme")).toStrictEqual(["history", `said on ${OLD}`]);
    expect(said.join("\n")).toContain("could not be kept");
    expect(said.at(-1)).toContain("nothing that someone wrote is lost");
  });

  // The last call before the site opens is the one that nothing else follows.
  it.each([
    ["while the new version starts", / up .* server$/u],
    ["when the new version just answered", /brand\.json$/u],
  ])("gives back the version from before to who stops it %s", async (_, at) => {
    const real = docker;
    const stopping: Deps["docker"] = (signal) => async (args, o) => {
      const trying = existsSync(layout("acme").update);
      const given = await real(signal)(args, o);
      if (trying && at.test(args.join(" "))) {
        stop.abort(new Error("Interrupted"));
      }
      return given;
    };
    await expect(
      update(parseOptions(["acme", "--image", NEW, "--root", root]), {
        ...deps(),
        docker: stopping,
      })
    ).resolves.toBeFalsy();
    untouched("acme");
    expect(holds("acme")).toStrictEqual(["history", `said on ${OLD}`]);
  });

  // The one that matters: whatever a killed run left, the next one ends it, and
  // what people wrote once they were let in is there.
  it.each<{ after: boolean; way: Way }>([
    { after: false, way: "works" },
    { after: true, way: "works" },
    { after: false, way: "unhealthy" },
    { after: true, way: "unhealthy" },
  ])(
    "ends what a run killed at any step left ($way, after the step: $after)",
    async ({ after, way }) => {
      ways.set(NEW, way);
      // Already here, so that every run makes the same calls.
      images.add(NEW);
      await run("acme");
      const last = calls.length;
      const first = calls.findIndex((line) => line.includes(" reload "));
      expect(first).toBeGreaterThan(0);
      // From the call that closes the site to the last one.
      const until = after ? last : last - 1;
      for (let call = after ? first + 1 : first; call <= until; call += 1) {
        hosts.clear();
        install("acme");
        calls = [];
        killAt = { after, call };
        // oxlint-disable-next-line no-await-in-loop -- Each run starts from what the one before left.
        await expect(run("acme")).rejects.toThrow("killed");
        const written = holds("acme").filter((what) => what.startsWith("said"));

        killAt = { after: false, call: Infinity };
        // oxlint-disable-next-line no-await-in-loop -- The same.
        await run("acme");
        const { databases, server } = host("acme");
        const now = holds("acme");
        expect({
          asked: readEnv(layout("acme").settings).POPOS_IMAGE,
          call,
          databases: [...databases.keys()],
          kept: written.every((what) => now.includes(what)),
          marked: existsSync(layout("acme").update),
          open: isOpen("acme"),
          // Going back and staying are both right, and never a mix.
          rest: now.filter((what) => !what.startsWith("said")),
          state: server?.state,
          wrote: now.length > 0 && !now.some((what) => what.startsWith("lost")),
        }).toStrictEqual({
          asked: server?.image,
          call,
          databases: ["popos"],
          kept: true,
          marked: false,
          open: true,
          rest: [
            "history",
            ...(server?.image === NEW ? [`migrated by ${NEW}`] : []),
          ],
          state: "0 healthy",
          wrote: true,
        });
      }
    },
    // A whole update for each step, each one written to the disk for real.
    60_000
  );

  // Of what is written beside a file before it takes its place.
  const half = (slug: string): string[] =>
    readdirSync(layout(slug).dir).filter((name) => name.startsWith("."));
  // The databases there are whenever the version from before is started.
  const roomTaken = (): { docker: Deps["docker"]; seen: string[][] } => {
    const seen: string[][] = [];
    const real = docker;
    return {
      docker: (signal) => async (args, o) => {
        const { settings } = layout("acme");
        if (
          args.includes("up") &&
          args.at(-1) === "server" &&
          readEnv(settings).POPOS_IMAGE === OLD
        ) {
          seen.push([...host("acme").databases.keys()]);
        }
        return await real(signal)(args, o);
      },
      seen,
    };
  };

  it("goes back when there is no room to say that people can be let in", async () => {
    disk.fails = isLetIn;
    await expect(run("acme")).resolves.toBeFalsy();
    untouched("acme");
    expect(holds("acme")).toStrictEqual(["history", `said on ${OLD}`]);
    expect(said.join("\n")).toContain("no space left on device");
    expect(said.join("\n")).toContain("nothing that someone wrote is lost");
    expect(half("acme")).toStrictEqual([]);
  });

  it("says that the site is closed while the disk stays full, and goes back later", async () => {
    let full = false;
    disk.fails = (file) => {
      full ||= isLetIn(file);
      return full;
    };
    await expect(run("acme")).rejects.toThrow(
      /no space left on device.*Going back did not end either.*npm run update -- acme/su
    );
    expect(isOpen("acme")).toBeFalsy();
    expect(holds("acme")).toStrictEqual(["history"]);
    // What the new version made no longer takes any of it.
    expect([...host("acme").databases.keys()]).toStrictEqual(["popos"]);
    expect(half("acme")).toStrictEqual([]);
    disk.fails = () => false;
    await expect(run("acme")).resolves.toBeFalsy();
    untouched("acme");
    expect(holds("acme")).toStrictEqual(["history", `said on ${OLD}`]);
  });

  // The file says it already, and a power cut could still take that back.
  it("neither goes back nor opens the site until it is sure that the disk says so", async () => {
    const real = docker;
    const breaking: Deps["docker"] = (signal) => async (args, o) => {
      const given = await real(signal)(args, o);
      if (args.includes("up") && args.at(-1) === "server") {
        disk.fails = (file) => file === layout("acme").dir;
      }
      return given;
    };
    await expect(
      update(parseOptions(["acme", "--image", NEW, "--root", root]), {
        ...deps(),
        docker: breaking,
      })
    ).rejects.toThrow(
      /stays on 1\.1\.0-bbbbbbbbbbbb.*may still be closed.*npm run update -- acme/su
    );
    const stays = (): void => {
      expect(host("acme").server).toStrictEqual({
        image: NEW,
        state: "0 healthy",
      });
      expect(isOpen("acme")).toBeFalsy();
      expect([...host("acme").databases.keys()]).toContain("popos_before");
      expect(holds("acme")).toStrictEqual(["history", `migrated by ${NEW}`]);
    };
    stays();
    await expect(run("acme")).rejects.toThrow("stays on 1.1.0-bbbbbbbbbbbb");
    stays();
    disk.fails = () => false;
    await expect(run("acme")).resolves.toBeTruthy();
    expect(host("acme").server?.image).toBe(NEW);
    expect(holds("acme")).toStrictEqual([
      "history",
      `migrated by ${NEW}`,
      `said on ${NEW}`,
    ]);
    expect([...host("acme").databases.keys()]).toStrictEqual(["popos"]);
    expect(existsSync(layout("acme").update)).toBeFalsy();
  });

  it("frees what the version that failed took before the one from before starts", async () => {
    ways.set(NEW, "unhealthy");
    const { docker: looking, seen } = roomTaken();
    await expect(
      update(parseOptions(["acme", "--image", NEW, "--root", root]), {
        ...deps(),
        docker: looking,
      })
    ).resolves.toBeFalsy();
    untouched("acme");
    expect(seen).toStrictEqual([["popos"]]);
  });

  it("frees it on the next run when the way back stopped in between", async () => {
    ways.set(NEW, "unhealthy");
    lastStatement = "COMMIT;";
    await expect(run("acme")).rejects.toThrow("Going back did not end");
    expect([...host("acme").databases.keys()].toSorted()).toStrictEqual([
      "popos",
      "popos_failed",
    ]);
    expect(holds("acme")).toStrictEqual(["history"]);
    lastStatement = undefined;
    const { docker: looking, seen } = roomTaken();
    await expect(
      update(parseOptions(["acme", "--image", NEW, "--root", root]), {
        ...deps(),
        docker: looking,
      })
    ).resolves.toBeFalsy();
    untouched("acme");
    expect(seen).toStrictEqual([["popos"]]);
  });

  it("opens the site again even when what failed can't be removed", async () => {
    ways.set(NEW, "unhealthy");
    const stuck = 'DROP DATABASE IF EXISTS "popos_failed" WITH (FORCE);';
    const real = docker;
    const making: Deps["docker"] = (signal) => async (args, o) => {
      // Nothing is there to remove when the copy is made.
      const copies = o?.input?.includes("TEMPLATE popos ") === true;
      refused = copies ? undefined : stuck;
      return await real(signal)(args, o);
    };
    await expect(
      update(parseOptions(["acme", "--image", NEW, "--root", root]), {
        ...deps(),
        docker: making,
      })
    ).rejects.toThrow("PostgreSQL refused it");
    expect(said.join("\n")).toContain("could not be removed yet");
    expect(host("acme").server).toStrictEqual({
      image: OLD,
      state: "0 healthy",
    });
    expect(isOpen("acme")).toBeTruthy();
    refused = undefined;
    await expect(run("acme")).resolves.toBeFalsy();
    untouched("acme");
    expect(holds("acme")).toContain(`said on ${OLD}`);
  });

  it("touches no database until it is told where the one from before is", async () => {
    const real = docker;
    const breaking: Deps["docker"] = (signal) => async (args, o) => {
      heard = o?.input?.includes(IS_ASIDE) !== true;
      return await real(signal)(args, o);
    };
    ways.set(NEW, "unhealthy");
    await expect(
      update(parseOptions(["acme", "--image", NEW, "--root", root]), {
        ...deps(),
        docker: breaking,
      })
    ).rejects.toThrow("Going back did not end");
    expect(host("acme").databases.get("popos_before")?.holds).toStrictEqual([
      "history",
    ]);
    heard = true;
    await expect(run("acme")).resolves.toBeFalsy();
    untouched("acme");
    expect(holds("acme")).toStrictEqual(["history", `said on ${OLD}`]);
  });

  it.each([
    ["no copy", []],
    ["the copy of an earlier run", ["older history"]],
  ])(
    "starts nothing on the only database when copying it did nothing and left %s",
    async (_, older) => {
      const real = docker;
      // Ends well, and what it was given never ran.
      const deaf: Deps["docker"] = (signal) => async (args, o) =>
        o?.input?.includes("TEMPLATE popos ") === true
          ? ""
          : await real(signal)(args, o);
      if (older.length > 0) {
        host("acme").databases.set("popos_before", {
          holds: [...older],
          open: false,
        });
      }
      ways.set(NEW, "unhealthy");
      await expect(
        update(parseOptions(["acme", "--image", NEW, "--root", root]), {
          ...deps(),
          docker: deaf,
        })
      ).resolves.toBeFalsy();
      expect(said.join("\n")).toContain("did not say that popos was copied");
      untouched("acme");
      expect(holds("acme")).toStrictEqual(["history", `said on ${OLD}`]);
    }
  );

  it("removes nothing until it is told that the one from before was put back", async () => {
    const real = docker;
    // Ends well, and what it was given never ran.
    const deaf: Deps["docker"] = (signal) => async (args, o) =>
      o?.input?.includes("popos_before RENAME TO popos;") === true
        ? ""
        : await real(signal)(args, o);
    ways.set(NEW, "unhealthy");
    await expect(
      update(parseOptions(["acme", "--image", NEW, "--root", root]), {
        ...deps(),
        docker: deaf,
      })
    ).rejects.toThrow("was put back");
    expect(host("acme").databases.get("popos_before")?.holds).toStrictEqual([
      "history",
    ]);
    expect(isOpen("acme")).toBeFalsy();
    await expect(run("acme")).resolves.toBeFalsy();
    untouched("acme");
    expect(holds("acme")).toStrictEqual(["history", `said on ${OLD}`]);
  });

  // A power cut could open it again, with the new version behind it.
  it("is sure that the disk says that the site is closed before it goes on", async () => {
    const sites = path.dirname(layout("acme").site);
    const synced: number[] = [];
    disk.fails = (file) => {
      if (file === sites) {
        synced.push(calls.length);
      }
      return false;
    };
    await run("acme");
    const reloads = calls.flatMap((line, i) =>
      line.includes(" reload ") ? [i] : []
    );
    // Right after, so that it can't keep a site closed either.
    expect(synced).toStrictEqual(reloads.map((i) => i + 1));
  });

  it.each([
    ["didn't fit", ".update-failed.log."],
    ["couldn't take its place", "update-failed.log"],
  ])("leaves nothing beside a log that %s", async (_, name) => {
    ways.set(NEW, "unhealthy");
    disk.fails = (file) => path.basename(file).startsWith(name);
    await expect(run("acme")).resolves.toBeFalsy();
    untouched("acme");
    expect(said.join("\n")).toContain("could not be kept");
    expect(half("acme")).toStrictEqual([]);
  });

  it("removes what a run killed while it kept a log left, and nothing else", async () => {
    const { dir } = layout("acme");
    const left = path.join(dir, ".update-failed.log.0123456789ab");
    const others = [".update-failed.log.mine", "update-failed.log"];
    for (const name of [path.basename(left), ...others]) {
      writeFileSync(path.join(dir, name), "what the server said");
    }
    await run("acme", "--dry-run");
    expect(existsSync(left)).toBeTruthy();
    await expect(run("acme")).resolves.toBeTruthy();
    expect(existsSync(left)).toBeFalsy();
    expect(readdirSync(dir)).toStrictEqual(expect.arrayContaining(others));
  });

  it("goes on when it can't remove that", async () => {
    // Stands in for a file that the disk doesn't let go.
    const left = path.join(
      layout("acme").dir,
      ".update-failed.log.0123456789ab"
    );
    mkdirSync(left);
    await expect(run("acme")).resolves.toBeTruthy();
    expect(host("acme").server?.image).toBe(NEW);
    expect(said.join("\n")).toContain("acme: WARNING: ");
    expect(said.join("\n")).toContain(left);
  });

  it("new-client and backup leave an update that didn't finish alone", async () => {
    failing = / stop server$/u;
    await expect(run("acme")).rejects.toThrow("Going back did not end");
    expect(existsSync(layout("acme").update)).toBeTruthy();
    failing = undefined;
    calls = [];
    await expect(
      newClient(
        { build: false, dryRun: false, root, slug: "acme" },
        { docker: docker(), say: deps().say }
      )
    ).rejects.toThrow("npm run update -- acme");
    await expect(
      runBackup("acme", checkRoot(root), {
        docker: docker(),
        env: {},
        now: Date.now,
        say: deps().say,
        signal: stop.signal,
      })
    ).rejects.toThrow("its version may not stay");
    expect(calls.join("\n")).not.toMatch(/ up | stop /u);
  });

  it("says that the site is closed when going back fails too, and ends it later", async () => {
    ways.set(NEW, "unhealthy");
    failing = /ps --all --quiet server/u;
    await expect(run("acme")).rejects.toThrow(
      /may be closed, and its data from before the update is kept.*npm run update -- acme/su
    );
    expect(isOpen("acme")).toBeFalsy();
    failing = undefined;
    await expect(run("acme")).resolves.toBeFalsy();
    untouched("acme");
  });

  it("keeps what the version that failed said when going back takes two runs", async () => {
    ways.set(NEW, "unhealthy");
    const real = docker;
    const breaking: Deps["docker"] = (signal) => async (args, o) => {
      const given = await real(signal)(args, o);
      if (args.includes("stop")) {
        failing = / reload /u;
      }
      return given;
    };
    await expect(
      update(parseOptions(["acme", "--image", NEW, "--root", root]), {
        ...deps(),
        docker: breaking,
      })
    ).rejects.toThrow("Going back did not end");
    failing = undefined;
    const log = layout("acme").updateLog;
    writeFileSync(log, "what the new version said");
    await expect(run("acme")).resolves.toBeFalsy();
    untouched("acme");
    expect(readFileSync(log, "utf-8")).toBe("what the new version said");
  });

  it("keeps a version that works when its site doesn't open, and opens it later", async () => {
    const real = docker;
    const breaking: Deps["docker"] = (signal) => async (args, o) => {
      const given = await real(signal)(args, o);
      if (args.includes("up") && args.at(-1) === "server") {
        failing = / reload /u;
      }
      return given;
    };
    await expect(
      update(parseOptions(["acme", "--image", NEW, "--root", root]), {
        ...deps(),
        docker: breaking,
      })
    ).rejects.toThrow(
      /stays on 1\.1\.0-bbbbbbbbbbbb.*may still be closed.*npm run update -- acme/su
    );
    expect(host("acme").server?.image).toBe(NEW);
    expect(isOpen("acme")).toBeFalsy();
    failing = undefined;
    await expect(run("acme")).resolves.toBeTruthy();
    expect(host("acme").server?.image).toBe(NEW);
    expect(isOpen("acme")).toBeTruthy();
    expect([...host("acme").databases.keys()]).toStrictEqual(["popos"]);
  });

  it("waits for the answers under way, and not for ever", async () => {
    host("acme").replies = [2, 1, 0];
    await run("acme");
    expect(calls.filter((line) => line.includes("-d popos"))).toHaveLength(3);
    expect(said.join("\n")).not.toContain("cut short");

    hosts.clear();
    install("acme");
    host("acme").replies = [1];
    await expect(run("acme", "--wait", "5")).resolves.toBeTruthy();
    expect(said.join("\n")).toContain("1 answer was cut short");
  });

  it.each<[string, () => void]>([
    [
      "0.5 GB are free",
      () => {
        free = GIGABYTE / 2;
      },
    ],
    [
      // The backup took what was there.
      "0.6 GB are free",
      () => {
        writeFileSync(path.join(layout("acme").dir, "backup.env"), "");
        backup = async () => {
          free = 0.6 * GIGABYTE;
          return await Promise.resolve(true);
        };
      },
    ],
    [
      // From before each installation had a network of its own.
      "npm run new-client -- acme",
      () => {
        host("acme").network = undefined;
      },
    ],
    [
      "not both on the network popos-acme_proxy",
      () => {
        host("acme").network = ["proxy"];
      },
    ],
    [
      "network popos-acme_proxy, where the next version answers",
      () => {
        host("acme").network = ["server"];
      },
    ],
    [
      "runs on PostgreSQL 18 and this checkout brings 19",
      () => {
        postgres = "postgres:19.0-trixie@sha256:9c1f2a";
      },
    ],
    [
      "no longer on this host",
      () => {
        images.delete(OLD);
      },
    ],
    [
      "not healthy now (3 unhealthy)",
      () => {
        host("acme").server = { image: OLD, state: "3 unhealthy" };
      },
    ],
    [
      "it failed",
      () => {
        // The proxy is down.
        failing = / wget /u;
      },
    ],
    [
      "no key can read it",
      () => {
        writeFileSync(path.join(layout("acme").dir, "backup.env"), "");
        backup = async () =>
          await Promise.reject(new Error("no key can read it"));
      },
    ],
    [
      "cannot read",
      () => {
        chmodSync(path.join(base, "brand", "brand.json"), 0o600);
      },
    ],
  ])("changes nothing when it finds first that %s", async (why, breaks) => {
    images.add(NEW);
    breaks();
    await expect(run("acme")).resolves.toBeFalsy();
    expect(said.join("\n")).toContain("not touched");
    expect(said.join("\n")).toContain(why);
    expect(calls.join("\n")).not.toMatch(/ stop | up | reload /u);
    expect(existsSync(layout("acme").update)).toBeFalsy();
  });

  it("an image that can't be had stops nothing", async () => {
    failing = /^pull/u;
    await expect(run("acme")).rejects.toThrow("it failed");
    failing = undefined;
    untouched("acme");
    expect(calls.join("\n")).not.toContain(" reload ");
  });

  it("has the PostgreSQL of this checkout before it closes the site", async () => {
    images.delete(POSTGRES);
    await expect(run("acme")).resolves.toBeTruthy();
    const pulled = calls.indexOf(`pull ${POSTGRES}`);
    expect(pulled).toBeGreaterThan(-1);
    expect(pulled).toBeLessThan(
      calls.findIndex((line) => line.includes(" reload "))
    );
    expect(said.join("\n")).toContain(`Downloading ${POSTGRES}`);
  });

  it("a registry that doesn't answer keeps no site closed", async () => {
    images.add(NEW);
    images.delete(POSTGRES);
    online = false;
    await expect(run("acme")).resolves.toBeFalsy();
    untouched("acme");
    expect(said.join("\n")).toContain(
      "acme: not touched, no route to the registry"
    );
    expect(calls.join("\n")).not.toMatch(/ stop | up | reload /u);
  });

  it("makes the encrypted backup first when there is one to make, and says when there isn't", async () => {
    await run("acme");
    expect(backups).toStrictEqual([]);
    expect(said.join("\n")).toContain("WARNING: it has no backups");

    hosts.clear();
    install("acme");
    writeFileSync(path.join(layout("acme").dir, "backup.env"), "");
    said = [];
    await run("acme");
    expect(backups).toStrictEqual(["acme"]);
    expect(said.join("\n")).not.toContain("WARNING");
  });

  it("goes to the next installation only when the one before works", async () => {
    install("beta");
    install("gamma");
    const real = docker;
    // The same version fails for beta alone.
    const forBeta: Deps["docker"] = (signal) => async (args, o) => {
      const line = args.join(" ");
      ways.set(NEW, line.includes("/beta/") ? "unhealthy" : "works");
      return await real(signal)(args, o);
    };
    const all = async (): Promise<boolean> =>
      await update(parseOptions(["--all", "--image", NEW, "--root", root]), {
        ...deps(),
        docker: forBeta,
      });
    await expect(all()).resolves.toBeFalsy();
    expect(host("acme").server?.image).toBe(NEW);
    untouched("beta");
    untouched("gamma");
    expect(holds("gamma")).toStrictEqual(["history"]);
    expect(said.at(-1)).toBe("Not touched, since beta did not end well: gamma");
  });

  it("a site that stops answering holds the others, and nobody's words are thrown away", async () => {
    install("beta");
    siteSays = "it answered 502";
    await expect(run("acme", "beta")).resolves.toBeFalsy();
    expect(host("acme").server?.image).toBe(NEW);
    expect(holds("acme")).toContain(`said on ${NEW}`);
    expect(said.join("\n")).toContain("does not answer: it answered 502");
    untouched("beta");
  });

  it("a dry run only looks", async () => {
    images.delete(POSTGRES);
    await expect(run("acme", "--dry-run")).resolves.toBeTruthy();
    untouched("acme");
    expect(images.has(NEW)).toBeFalsy();
    expect(images.has(POSTGRES)).toBeFalsy();
    expect(said).toContain(
      `${POSTGRES} is not on this host yet: it would be downloaded first`
    );
    expect(calls.join("\n")).not.toMatch(/ stop | up | reload |^pull/mu);
    expect(said.at(-1)).toBe(
      "acme: would go from 1.0.0-aaaaaaaaaaaa to 1.1.0-bbbbbbbbbbbb. Everything checks out"
    );
  });

  it("refuses an installation that isn't there or never finished", async () => {
    await expect(run("acme", "globex")).rejects.toThrow(
      "no finished installation globex"
    );
    untouched("acme");
    const { settings } = layout("acme");
    writeFileSync(
      settings,
      readFileSync(settings, "utf-8").replace("'yes'", "'no'")
    );
    await expect(run("acme")).rejects.toThrow("no finished installation acme");
    await expect(run("--all")).rejects.toThrow("no finished installation");
  });

  it("refuses to guess from a damaged record of how far it got", async () => {
    writeFileSync(layout("acme").update, '{"from":1}');
    await expect(run("acme")).rejects.toThrow("update.json is damaged");
    expect(calls.join("\n")).not.toMatch(/ stop | up | reload /u);
  });
});
