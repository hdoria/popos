// What `npm run installations` says of every installation of a host
// (docs/new-client.md), with a Docker that only answers. The real ones are
// asked in new-client-docker.test.ts.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  test,
  vi,
} from "vitest";

import { NOT_SENT } from "../ops/backup";
import { markSent, publish } from "../ops/copies";
import type { Kind } from "../ops/copies";
import { layoutOf } from "../ops/installation";
import {
  COUNTS,
  hostStatus,
  parseOptions,
  report,
  wellIs,
} from "../ops/installations";
import type { Deps, HostStatus, Limits } from "../ops/installations";
import { REPO, rootFlag, UsageError } from "../ops/new-client";
import type { Docker } from "../ops/new-client";
import { markOf } from "../src/core/postgres/revocations";

const NOW = Date.UTC(2026, 11, 24, 12);
const HOUR = 3_600_000;
const IMAGE = "popos:0.8.1-ed59070a17";
const UP = "Up 3 hours (healthy)";
const LIMITS: Limits = { maxHours: 24, minFree: 0 };

interface Fake {
  counts: Map<string, string | Error>;
  disk: string;
  dockerRoot: string;
  site: Map<string, string>;
  states: [
    project: string,
    service: string,
    image: string,
    status: string,
    id?: string,
  ][];
}

const CERTIFICATE = path.join(import.meta.dirname, "fixtures", "test-root.crt");

let base = "";
let root = "";
let fake: Fake;
let calls: string[][] = [];
let asked: Parameters<Deps["site"]>[0][] = [];

const answer = (args: string[]): string => {
  calls.push(args);
  if (args[0] === "ps") {
    return fake.states
      .map(([project, service, image, status, id]) =>
        [id ?? `${project}-${service}`, project, service, image, status].join(
          "\t"
        )
      )
      .join("\n");
  }
  if (args[0] === "info") {
    return fake.dockerRoot;
  }
  if (args.includes("df")) {
    return `Filesystem 1024-blocks Used Available Capacity Mounted on\n${fake.disk}`;
  }
  if (args.includes("cat")) {
    return "its own authority";
  }
  const said = fake.counts.get(args[3] ?? "") ?? "8000000|0|0|0";
  if (said instanceof Error) {
    throw said;
  }
  return said;
};
// A Docker of its own for each limit of time, as the command makes them.
const docker = (): Docker => async (args) =>
  await Promise.resolve(answer(args));
const deps = (more: Partial<Deps> = {}): Deps => ({
  docker,
  now: () => NOW,
  signal: new AbortController().signal,
  site: async (o) => {
    asked.push(o);
    return await Promise.resolve(fake.site.get(o.domain));
  },
  ...more,
});
const status = async (
  limits: Partial<Limits> = {},
  more: Partial<Deps> = {}
): Promise<HostStatus> =>
  await hostStatus(root, { ...LIMITS, ...limits }, deps(more));

const copy = async (
  slug: string,
  kind: Kind,
  at: number,
  sent = true
): Promise<void> => {
  const text = "encrypted";
  const file = kind === "backups" ? "database.dump.age" : "people.json.age";
  const made = await publish(
    path.join(base, "copies", slug),
    kind,
    at,
    async (dir) => {
      writeFileSync(path.join(dir, file), text);
      return await Promise.resolve({
        files: {
          [file]: {
            bytes: text.length,
            sha256: createHash("sha256").update(text).digest("hex"),
          },
        },
        installation: `${slug}-1`,
        registry: { id: "aa", ...markOf([], 0) },
        slug,
      });
    }
  );
  if (sent) {
    markSent(made, at);
  }
};

const settingsOf = (slug: string, more: Record<string, string> = {}): void => {
  const layout = layoutOf(root, slug);
  mkdirSync(layout.dir, { recursive: true });
  writeFileSync(
    layout.settings,
    Object.entries({
      POPOS_BRAND_DIR: path.join(base, "brand"),
      POPOS_DOMAIN: `chat.${slug}.com`,
      POPOS_IMAGE: IMAGE,
      POPOS_INSTALLED: "yes",
      POPOS_TLS: "public",
      POPOS_URL: `https://chat.${slug}.com`,
      ...more,
    })
      .map(([name, value]) => `${name}='${value}'\n`)
      .join("")
  );
};

// One where everything is as it should be.
const install = async (slug: string, now = NOW): Promise<void> => {
  settingsOf(slug);
  writeFileSync(
    path.join(layoutOf(root, slug).dir, "backup.env"),
    `POPOS_BACKUP_RECIPIENTS='age1${"q".repeat(58)}'\nPOPOS_BACKUP_DIR='${path.join(base, "copies")}'\nPOPOS_BACKUP_SEND='/usr/local/bin/send-copy'\n`
  );
  fake.states.push(
    [`popos-${slug}`, "server", IMAGE, UP],
    [`popos-${slug}`, "database", "postgres:18", UP]
  );
  await copy(slug, "backups", now - 5 * HOUR);
  await copy(slug, "registry", now - HOUR);
};
const problemsOf = (host: HostStatus, slug: string): string[] | undefined =>
  host.installations.find((one) => one.slug === slug)?.problems;

const files = (): string[] =>
  readdirSync(base, { recursive: true }).map(String).toSorted();
const askedOf = (slug: string): (typeof asked)[0] | undefined =>
  asked.findLast(({ domain }) => domain === `chat.${slug}.com`);
// A Docker that answers all but one question, and says what the real one does
// when its time ends.
const hangingOn =
  (...question: string[]) =>
  (signal: AbortSignal): Docker =>
  async (args) => {
    if (question.every((word) => args.includes(word))) {
      await new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          reject(new Error("Interrupted"));
        });
      });
    }
    return answer(args);
  };

const slow = hangingOn("popos-acme-database", "psql");

// The command itself, with a Docker that only prints what `answer` says.
const run = async (
  ...args: string[]
): Promise<{ code: unknown; out: string }> => {
  const bin = path.join(base, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    path.join(bin, "docker"),
    `#!/bin/sh
case "$*" in
  ps*) echo '${answer(["ps"])}' ;;
  info*) echo '${answer(["info"])}' ;;
  *df*) echo '${answer(["df"])}' ;;
  *psql*) echo '${answer(["psql"])}' ;;
  *root.crt) cat '${CERTIFICATE}' ;;
esac
`,
    { mode: 0o755 }
  );
  return await new Promise((resolve) => {
    execFile(
      "npx",
      ["-y", "tsx@4.23.16", "ops/installations.ts", "--root", root, ...args],
      {
        cwd: REPO,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
      },
      (error, stdout, stderr) => {
        resolve({ code: error ? error.code : 0, out: stdout + stderr });
      }
    );
  });
};

// The commands are for Linux and macOS.
describe.skipIf(process.platform === "win32")(
  "the installations of a host",
  () => {
    beforeEach(async () => {
      base = realpathSync(mkdtempSync(path.join(tmpdir(), "installations-")));
      root = path.join(base, "installations");
      mkdirSync(path.join(base, "copies"));
      mkdirSync(path.join(base, "brand"), { mode: 0o755 });
      writeFileSync(
        path.join(base, "brand", "brand.json"),
        JSON.stringify({ name: "Acme Works" }),
        { mode: 0o644 }
      );
      fake = {
        counts: new Map(),
        disk: "/dev/vda1 1000000 700000 300000 70% /var/lib/postgresql",
        dockerRoot: "/not/on/this/host",
        site: new Map(),
        states: [["popos-proxy", "caddy", "caddy:2", "Up 3 hours"]],
      };
      calls = [];
      asked = [];
      await install("acme");
      await install("globex");
    });
    afterEach(() => {
      rmSync(base, { force: true, recursive: true });
    });

    it("shows each one, and that nothing is wrong", async () => {
      fake.counts.set("popos-globex-database", "2500000000|2|1|4000");
      const host = await status();
      expect(host.installations[1]).toStrictEqual({
        backupAt: NOW - 5 * HOUR,
        database: "healthy",
        databaseBytes: 2_500_000_000,
        image: IMAGE,
        problems: [],
        replies: { oldestMs: 4000, running: 1, waiting: 2 },
        server: "healthy",
        slug: "globex",
        url: "https://chat.globex.com",
      });
      expect(host.disk).toStrictEqual({
        freeBytes: 300_000 * 1024,
        totalBytes: 1_000_000 * 1024,
      });
      expect(wellIs(host)).toBeTruthy();
      expect(report(host)).toStrictEqual([
        "INSTALLATION  VERSION           SERVER   DATABASE         REPLIES               BACKUP     ADDRESS",
        "acme          0.8.1-ed59070a17  healthy  healthy, 0.0 GB  0 waiting, 0 running  5.0 h ago  https://chat.acme.com",
        "globex        0.8.1-ed59070a17  healthy  healthy, 2.5 GB  2 waiting, 1 running  5.0 h ago  https://chat.globex.com",
        "Disk: 0.3 GB free of 1.0 GB (30%)",
        "Nothing is wrong",
      ]);
    });

    it("only reads: no command that changes anything, and every query read-only", async () => {
      const before = files();
      await status();
      expect(files()).toStrictEqual(before);
      const changing = calls.filter(
        (args) =>
          !["ps", "info"].includes(args[0] ?? "") &&
          !(
            args[0] === "exec" &&
            args.some((arg) => ["psql", "df", "cat"].includes(arg))
          )
      );
      expect(changing).toStrictEqual([]);
      const queries = calls.filter((args) => args.includes("psql"));
      expect(queries).toHaveLength(2);
      for (const args of queries) {
        expect(args[2]).toContain("default_transaction_read_only=on");
        expect(args[2]).toContain("statement_timeout=");
        expect(args.at(-1)).toBe(COUNTS);
      }
    });

    it("says what is wrong with one, and still shows the others", async () => {
      fake.states = fake.states.map((state) =>
        state[0] === "popos-acme" && state[1] === "server"
          ? ["popos-acme", "server", IMAGE, "Restarting (1) 5 seconds ago"]
          : state
      );
      fake.site.set("chat.acme.com", "it answered 502");
      fake.counts.set("popos-acme-database", new Error("psql:\n  no answer"));
      const host = await status();
      expect(problemsOf(host, "acme")).toStrictEqual([
        "server: Restarting (1) 5 seconds ago",
        "database: psql: no answer",
        "site: https://chat.acme.com: it answered 502",
      ]);
      expect(problemsOf(host, "globex")).toStrictEqual([]);
      expect(wellIs(host)).toBeFalsy();
      expect(report(host)).toContain(
        "PROBLEM acme: server: Restarting (1) 5 seconds ago"
      );
      expect(report(host)).not.toContain("Nothing is wrong");
    });

    it("a container that is gone, stopped or not healthy is a problem", async () => {
      fake.states = [
        ["popos-acme", "server", IMAGE, "Up 2 minutes (unhealthy)"],
        ["popos-globex", "server", IMAGE, UP],
        ["popos-globex", "database", "postgres:18", "Exited (0) 2 hours ago"],
      ];
      const host = await status();
      expect(problemsOf(host, "acme")).toStrictEqual([
        "server: Up 2 minutes (unhealthy)",
        "database: missing",
      ]);
      expect(problemsOf(host, "globex")).toStrictEqual([
        "database: Exited (0) 2 hours ago",
      ]);
      // With no database to look from, the disk isn't measured, and it says so.
      expect(host.disk).toBeNull();
      expect(host.problems).toStrictEqual(["disk: not measured"]);
      expect(calls.some((args) => args.includes("psql"))).toBeFalsy();
    });

    it("never enters another project's database to measure the disk", async () => {
      fake.states = [
        ["shop", "database", "mysql:8", UP],
        ["popos-elsewhere", "database", "postgres:18", UP],
        ["popos-acme", "server", IMAGE, UP],
      ];
      const host = await status();
      expect(host.disk).toBeNull();
      expect(host.problems).toStrictEqual(["disk: not measured"]);
      expect(calls.filter(([verb]) => verb === "exec")).toStrictEqual([]);
    });

    it("the one that works counts when a replacement was cut short", async () => {
      fake.states.unshift([
        "popos-acme",
        "server",
        "popos:0.8.0-old",
        "Exited (143) 1 minute ago",
        "left",
      ]);
      const host = await status();
      expect(host.installations[0]).toMatchObject({
        image: IMAGE,
        problems: [],
        server: "healthy",
      });
    });

    it("says when the version that runs is not the one in the settings", async () => {
      settingsOf("acme", { POPOS_IMAGE: "popos:0.9.0-aaaaaaaaaa" });
      expect(problemsOf(await status(), "acme")).toStrictEqual([
        `version: runs 0.8.1-ed59070a17, and its settings say 0.9.0-aaaaaaaaaa. Run: npm run new-client -- acme --root ${root}`,
      ]);
    });

    it("a reply waiting for more than 10 minutes is stuck", async () => {
      fake.counts.set("popos-acme-database", "8000000|1|0|600000");
      fake.counts.set("popos-globex-database", "8000000|1|0|660000");
      const host = await status();
      expect(problemsOf(host, "acme")).toStrictEqual([]);
      expect(problemsOf(host, "globex")).toStrictEqual([
        "replies: one has waited 11 minutes for its agent",
      ]);
    });

    it("an answer without its four counts is no count", async () => {
      fake.counts.set("popos-acme-database", "");
      fake.counts.set("popos-globex-database", "8000000|1");
      const host = await status();
      for (const slug of ["acme", "globex"]) {
        expect(problemsOf(host, slug)).toStrictEqual([
          "database: it gave no counts",
        ]);
      }
      expect(host.installations[0]?.replies).toBeNull();
    });

    it("says how old the copies are, and when nothing leaves the host", async () => {
      const host = await status({ maxHours: 4 });
      expect(problemsOf(host, "acme")).toStrictEqual([
        "backup: the newest good copy is 5.0 h old",
        "backup off the host: the newest good copy is 5.0 h old",
      ]);
      const settings = path.join(layoutOf(root, "acme").dir, "backup.env");
      writeFileSync(
        settings,
        readFileSync(settings, "utf-8").replace(/POPOS_BACKUP_SEND.*\n/u, "")
      );
      expect(problemsOf(await status(), "acme")).toStrictEqual([NOT_SENT]);
      rmSync(settings);
      const [first, ...more] = problemsOf(await status(), "acme") ?? [];
      expect(first).toMatch(/^backup: .*not set up/u);
      expect(first).toMatch(new RegExp(` --root ${root}$`, "u"));
      expect(more).toStrictEqual([]);
    });

    it("a damaged newest copy and one never made", async () => {
      await copy("acme", "backups", NOW - HOUR);
      const kinds = path.join(base, "copies", "acme", "backups");
      const newest = path.join(
        kinds,
        readdirSync(kinds).toSorted().at(-1) ?? ""
      );
      writeFileSync(path.join(newest, "database.dump.age"), "cut");
      rmSync(path.join(base, "copies", "globex", "backups"), {
        recursive: true,
      });
      const host = await status();
      expect(problemsOf(host, "acme")).toStrictEqual([
        `backup: ${newest}, the newest one, is damaged: database.dump.age is missing or cut`,
      ]);
      expect(problemsOf(host, "globex")).toStrictEqual([
        "backup: never made",
        "backup off the host: never made",
      ]);
      expect(host.installations[1]?.backupAt).toBe("never");
      expect(report(host)[2]).toContain("never");
      // With no good one left, a copy was still made.
      for (const name of readdirSync(kinds)) {
        writeFileSync(path.join(kinds, name, "database.dump.age"), "cut");
      }
      const damaged = await status();
      expect(damaged.installations[0]?.backupAt).toBe("damaged");
      expect(report(damaged)[1]).toContain("  damaged  ");
      expect(problemsOf(damaged, "acme")).toContain(
        `backup: ${newest}, the newest one, is damaged: database.dump.age is missing or cut`
      );
    });

    it("asks the site as the proxy serves it, with its own authority when it signs", async () => {
      await status();
      expect(askedOf("acme")).toStrictEqual({
        ca: undefined,
        domain: "chat.acme.com",
        host: "127.0.0.1",
        name: "Acme Works",
        port: 443,
      });
      settingsOf("acme", { POPOS_TLS: "internal" });
      const { proxy, proxySettings } = layoutOf(root, "acme");
      mkdirSync(proxy);
      writeFileSync(proxySettings, "POPOS_HTTPS_PORT='127.0.0.1:8443'\n");
      await status();
      expect(askedOf("acme")).toMatchObject({
        ca: "its own authority",
        port: 8443,
      });
      expect(askedOf("globex")).toMatchObject({ ca: undefined, port: 8443 });
      // Behind a tunnel, its own authority signs for them all.
      writeFileSync(
        proxySettings,
        "POPOS_HTTP_PORT='127.0.0.1:8080'\nPOPOS_HTTPS_PORT='127.0.0.1:8443'\nPOPOS_TUNNEL='cloudflare'\n"
      );
      await status();
      expect(askedOf("globex")).toMatchObject({ ca: "its own authority" });
    });

    it("one that never finished, or that can't be read, holds no other", async () => {
      settingsOf("acme", { POPOS_INSTALLED: "" });
      writeFileSync(layoutOf(root, "globex").settings, "not a setting\n");
      mkdirSync(path.join(root, "_restoring-initech"));
      const host = await status();
      expect(problemsOf(host, "acme")).toStrictEqual([
        `never finished. Run: npm run new-client -- acme --root ${root}`,
      ]);
      expect(problemsOf(host, "globex")).toHaveLength(1);
      expect(problemsOf(host, "globex")?.[0]).toMatch(/^settings: /u);
      expect(host.problems).toStrictEqual([
        `a restore of initech did not finish. Run npm run restore again, with --root ${root}`,
      ]);
    });

    it("an update that stopped halfway is ended by its own command", async () => {
      writeFileSync(layoutOf(root, "acme").update, "{}");
      settingsOf("acme", { POPOS_IMAGE: "popos-server:9.9.9" });
      const ends = `npm run update -- acme --root ${root}`;
      const host = await status();
      const [first, second] = problemsOf(host, "acme") ?? [];
      expect(first).toBe(
        `update: under way, or one that did not finish. If it is not running: ${ends}`
      );
      expect(second).toContain("and its settings say 9.9.9");
      expect(second).toContain(`Run: ${ends}`);
      expect(problemsOf(host, "globex")).toStrictEqual([]);
    });

    it("suggests no --root for the usual one", async () => {
      vi.stubEnv("HOME", base);
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      root = path.join(base, ".config", "popos", "installations");
      settingsOf("acme", { POPOS_INSTALLED: "" });
      mkdirSync(path.join(root, "_restoring-initech"));
      const host = await status();
      expect(problemsOf(host, "acme")).toStrictEqual([
        "never finished. Run: npm run new-client -- acme",
      ]);
      expect(host.problems).toStrictEqual([
        "a restore of initech did not finish. Run npm run restore again",
      ]);
    });

    it("a folder without settings is a problem, and never left out", async () => {
      rmSync(layoutOf(root, "acme").settings);
      // Its disk isn't there.
      symlinkSync(path.join(base, "gone"), path.join(root, "initech"));
      mkdirSync(path.join(root, "lost+found"));
      writeFileSync(path.join(root, "notes"), "");
      const host = await status();
      expect(
        host.installations.map(({ slug }) => slug).toSorted()
      ).toStrictEqual(["acme", "globex", "initech"]);
      const missing = (slug: string): string =>
        `settings: ${layoutOf(root, slug).settings} is missing or can't be reached`;
      expect(problemsOf(host, "acme")).toStrictEqual([missing("acme")]);
      expect(problemsOf(host, "initech")).toStrictEqual([
        missing("initech"),
        "server: missing",
        "database: missing",
      ]);
      expect(problemsOf(host, "globex")).toStrictEqual([]);
      expect(report(host)).not.toContain("Nothing is wrong");
    });

    it("shows what wasn't measured as unknown, and what was as it is", async () => {
      writeFileSync(layoutOf(root, "acme").settings, "not a setting\n");
      writeFileSync(
        path.join(layoutOf(root, "globex").dir, "backup.env"),
        "not a setting\n"
      );
      const host = await status();
      expect(host.installations[0]).toMatchObject({
        backupAt: null,
        database: "healthy",
        image: IMAGE,
        replies: null,
        server: "healthy",
        url: null,
      });
      expect(host.installations[1]?.backupAt).toBeNull();
      const [, acme, globex] = report(host);
      expect(acme?.split(/ {2,}/u)).toStrictEqual([
        "acme",
        "0.8.1-ed59070a17",
        "healthy",
        "healthy",
        "unknown",
        "unknown",
        "unknown",
      ]);
      expect(globex?.split(/ {2,}/u)[5]).toBe("unknown");
    });

    it("little free disk is a problem", async () => {
      const enough = await status({ minFree: 30 });
      expect(enough.problems).toStrictEqual([]);
      const little = await status({ minFree: 31 });
      expect(little.problems).toStrictEqual([
        "disk: 0.3 GB free of 1.0 GB (30%)",
      ]);
      // On the host itself, it needs no container.
      fake.dockerRoot = base;
      fake.disk = "";
      const { disk } = await status();
      expect(disk?.totalBytes).toBeGreaterThan(1e10);
    });

    it("one that never answers ends by its own limit, and stopping stops all", async () => {
      const host = await status({}, { docker: slow, limitMs: 200 });
      expect(problemsOf(host, "acme")).toStrictEqual([
        "database: no answer in 0.2 seconds",
      ]);
      expect(problemsOf(host, "globex")).toStrictEqual([]);
      const stop = new AbortController();
      const stopped = status({}, { docker: slow, signal: stop.signal });
      setTimeout(() => {
        stop.abort(new Error("stopped"));
      }, 50);
      await expect(stopped).rejects.toThrow("stopped");
    });

    it("a Docker that never answers for the host says so, not that it was interrupted", async () => {
      await expect(
        status({}, { docker: hangingOn("ps"), limitMs: 200 })
      ).rejects.toThrow(/^Docker: no answer in 0\.2 seconds$/u);
      const host = await status({}, { docker: hangingOn("df"), limitMs: 200 });
      expect(host.problems).toStrictEqual(["disk: no answer in 0.2 seconds"]);
    });

    it("the command ends with 0 when all is well, and with 1 when a site is down", async () => {
      const site = createServer(
        {
          cert: readFileSync(CERTIFICATE),
          key: readFileSync(CERTIFICATE.replace(/crt$/u, "key")),
        },
        (_request, response) => {
          response.end('{"name":"Acme Works"}');
        }
      );
      onTestFinished(() => {
        site.close();
      });
      site.listen(0, "127.0.0.1");
      await once(site, "listening");
      const at = site.address();
      const port = typeof at === "object" ? at?.port : undefined;
      rmSync(path.join(base, "copies", "acme"), { recursive: true });
      rmSync(layoutOf(root, "globex").dir, { recursive: true });
      await install("acme", Date.now());
      // The name the certificate is for.
      settingsOf("acme", { POPOS_DOMAIN: "localhost", POPOS_TLS: "internal" });
      const { proxy, proxySettings } = layoutOf(root, "acme");
      mkdirSync(proxy);
      writeFileSync(
        proxySettings,
        `POPOS_HTTPS_PORT='127.0.0.1:${String(port)}'\n`
      );

      const well = await run();
      expect(well.out).toContain("Nothing is wrong");
      expect(well.code).toBe(0);

      site.close();
      const down = await run();
      expect(down.out).toContain("PROBLEM acme: site: ");
      expect(down.code).toBe(1);
    }, 60_000);

    it("a folder without installations is an error, never all well", async () => {
      root = path.join(base, "another");
      await expect(status()).rejects.toThrow(/no installation in/u);
      mkdirSync(root);
      await expect(status()).rejects.toThrow(/no installation in/u);
    });
  }
);

test("a suggested command keeps a root whole in the shell", () => {
  expect(rootFlag("/srv/popos")).toBe(" --root /srv/popos");
  for (const other of ["/srv/my popos", "/srv/a;b", "/srv/$(id)"]) {
    expect(rootFlag(other)).toBe(` --root '${other}'`);
  }
});

test("the options and what they refuse", () => {
  expect(parseOptions(["--root", "/srv/popos", "--json"])).toStrictEqual({
    json: true,
    maxHours: 24,
    minFree: 10,
    root: "/srv/popos",
  });
  expect(parseOptions(["--max-hours", "2", "--min-free", "5"])).toMatchObject({
    json: false,
    maxHours: 2,
    minFree: 5,
  });
  for (const args of [
    ["--max-hours", "0"],
    ["--max-hours", "day"],
    ["--min-free", "100"],
    ["--min-free", "some"],
    ["--slug", "acme"],
    ["acme"],
  ]) {
    expect(() => parseOptions(args)).toThrow(UsageError);
  }
});
