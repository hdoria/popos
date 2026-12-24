// How every installation of this host is, in one table (docs/new-client.md,
// "See how they all are"). It changes nothing, and reads only states, sizes,
// counts and ages: never a message, a name or a document. It runs on the host,
// as whoever controls Docker, so no installation can ask about another.
//   npm run installations
//   npm run installations -- --json
import { existsSync, readdirSync, realpathSync, statfsSync } from "node:fs";
import { parseArgs } from "node:util";

import { command, copiesOf, NOT_SENT } from "./backup";
import {
  checkBrand,
  checkRoot,
  DATABASE,
  isSlug,
  layoutOf,
  proxyAt,
  readEnv,
  slugsIn,
} from "./installation";
import type { Env, Layout } from "./installation";
import {
  askHttps,
  defaultRoot,
  dockerUntil,
  lines,
  REPO,
  rootFlag,
  UsageError,
} from "./new-client";
import type { Docker } from "./new-client";

export const USAGE = `Usage: npm run installations -- [options]

Shows how every installation of this host is: its version, server, database, waiting replies, backup and site, and the
disk they share. Ends with 1 when something is wrong, so a monitor can run it. It changes nothing and reads no content.

  --json               the same, for a program
  --max-hours <n>      how old the newest backup may be (24)
  --min-free <n>       how much of the disk must be free, in percent (10)
  --root <folder>      where installations keep their files (~/.config/popos/installations)`;

const HOUR = 3_600_000;
const MINUTE = 60_000;
// One that doesn't answer must not hold the others.
const LIMIT = 30_000;
// An agent's reply starts within seconds. One waiting this long is stuck.
const STUCK = 10 * MINUTE;

// `null` is what wasn't measured, and a problem says why.
export interface InstallationStatus {
  slug: string;
  url: string | null;
  // The image its server runs, which a failed change can leave behind the one
  // in the settings. `null` when it has no server.
  image: string | null;
  // "healthy", or what Docker says of the container.
  server: string;
  database: string;
  databaseBytes: number | null;
  replies: { waiting: number; running: number; oldestMs: number } | null;
  // The newest good copy, or why there is none.
  backupAt: number | "never" | "damaged" | null;
  problems: string[];
}

export interface HostStatus {
  checkedAt: number;
  disk: { freeBytes: number; totalBytes: number } | null;
  installations: InstallationStatus[];
  // What is wrong with the host, not with one installation.
  problems: string[];
}

export interface Deps {
  docker: (signal: AbortSignal) => Docker;
  now: () => number;
  signal: AbortSignal;
  // How long the host, and then each installation, may take: 30 seconds unless
  // a test says less.
  limitMs?: number;
  // Why a site doesn't answer with its own brand, if it doesn't.
  site: typeof askHttps;
}

export interface Limits {
  maxHours: number;
  minFree: number;
}

interface Container {
  id: string;
  project: string;
  service: string;
  image: string;
  said: string;
}

const HEALTHY = "healthy";
const saying = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).replaceAll(
    /\s*\n\s*/gu,
    " "
  );

// What ran out of its time was not interrupted by anyone.
const whyNot = (error: unknown, time: AbortSignal, limit: number): string =>
  time.aborted ? `no answer in ${limit / 1000} seconds` : saying(error);

// "Up 3 hours (healthy)" says it all in one word. Anything else is shown as is.
const health = (status: string): string =>
  /^Up .*\(healthy\)$/u.test(status) ? HEALTHY : status;

const label = (name: string): string =>
  `{{.Label "com.docker.compose.${name}"}}`;

async function containersOn(run: Docker): Promise<Container[]> {
  const listed = await run([
    "ps",
    "--all",
    "--no-trunc",
    "--filter",
    "label=com.docker.compose.oneoff=False",
    "--format",
    `{{.ID}}\t${label("project")}\t${label("service")}\t{{.Image}}\t{{.Status}}`,
  ]);
  return lines(listed).map((line) => {
    const [id = "", project = "", service = "", image = "", status = ""] =
      line.split("\t");
    return { id, image, project, said: health(status), service };
  });
}

// A replacement that was cut short leaves two: the one that works counts.
function pick(
  containers: Container[],
  project: string,
  service: string
): Container | undefined {
  const all = containers.filter(
    (c) => c.project === project && c.service === service
  );
  return all.find((c) => c.said === HEALTHY) ?? all[0];
}

// The disk with Docker's volumes. On a Mac it is inside Docker's own machine,
// where only a container sees it. Never another project's: it isn't ours to
// enter.
async function diskOf(
  run: Docker,
  containers: Container[],
  slugs: string[]
): Promise<HostStatus["disk"]> {
  const folder = await run(["info", "--format", "{{.DockerRootDir}}"]);
  if (existsSync(folder)) {
    const { bavail, blocks, bsize } = statfsSync(folder);
    return { freeBytes: bavail * bsize, totalBytes: blocks * bsize };
  }
  const inside = containers.find(
    (c) =>
      c.service === "database" &&
      c.said === HEALTHY &&
      slugs.some((slug) => c.project === `popos-${slug}`)
  );
  if (!inside) {
    return null;
  }
  const said = await run([
    "exec",
    inside.id,
    "df",
    "-Pk",
    "/var/lib/postgresql",
  ]);
  const [, total, , free] = (lines(said).at(-1) ?? "").split(/\s+/u);
  const kilobytes = [Number(free), Number(total)];
  return kilobytes.every((n) => Number.isFinite(n) && n >= 0)
    ? { freeBytes: Number(free) * 1024, totalBytes: Number(total) * 1024 }
    : null;
}

export const gigabytes = (bytes: number): string =>
  `${(bytes / 1e9).toFixed(1)} GB`;

function diskLine(disk: { freeBytes: number; totalBytes: number }): string {
  const percent = Math.floor((disk.freeBytes / disk.totalBytes) * 100);
  return `${gigabytes(disk.freeBytes)} free of ${gigabytes(disk.totalBytes)} (${percent}%)`;
}

// Sizes, counts and an age, and nothing anyone wrote.
export const COUNTS = `SELECT pg_database_size(current_database()),
  count(*) FILTER (WHERE status = 'pending'),
  count(*) FILTER (WHERE status = 'running'),
  greatest(0, extract(epoch FROM now()) * 1000 - min(created_at) FILTER (WHERE status = 'pending'))::bigint
  FROM agent_replies WHERE status IN ('pending', 'running')`;

async function countsOf(
  run: Docker,
  database: string
): Promise<{
  bytes: number;
  replies: NonNullable<InstallationStatus["replies"]>;
}> {
  const said = await run([
    "exec",
    "--env",
    "PGOPTIONS=-c default_transaction_read_only=on -c statement_timeout=10000",
    database,
    "psql",
    "-X",
    "-A",
    "-t",
    "-q",
    "-U",
    "postgres",
    "-d",
    DATABASE,
    "-c",
    COUNTS,
  ]);
  const [bytes, waiting, running, oldestMs] = said
    .split("|")
    .map((n) => (/^\d+$/u.test(n) ? Number(n) : undefined));
  if (
    bytes === undefined ||
    waiting === undefined ||
    running === undefined ||
    oldestMs === undefined
  ) {
    throw new Error("it gave no counts");
  }
  return { bytes, replies: { oldestMs, running, waiting } };
}

async function siteProblem(
  run: Docker,
  d: Deps,
  o: { containers: Container[]; layout: Layout; settings: Env }
): Promise<string | undefined> {
  const proxy = proxyAt(readEnv(o.layout.proxySettings));
  const domain = o.settings.POPOS_DOMAIN ?? "";
  const { name } = checkBrand(o.settings.POPOS_BRAND_DIR ?? "", REPO);
  const caddy = pick(o.containers, proxy.name, "caddy");
  // Its own authority signs for a private network and behind a tunnel.
  const own = proxy.tunnel || o.settings.POPOS_TLS === "internal";
  const ca =
    own && caddy
      ? await run([
          "exec",
          caddy.id,
          "cat",
          "/data/caddy/pki/authorities/local/root.crt",
        ])
      : undefined;
  return await d.site({ ...proxy.https, ca, domain, name });
}

const hours = (ms: number): string => `${(ms / HOUR).toFixed(1)} h`;

function backupProblems(
  slug: string,
  root: string,
  o: { maxHours: number; now: number }
): { at: number | "never" | "damaged"; problems: string[] } {
  const { rows, sends } = copiesOf(slug, root, o);
  const problems = rows
    // Without a destination nothing is off the host, which is said once.
    .filter((row) => !row.ok && (sends || !row.what.endsWith("off the host")))
    .map(({ at, damaged, what }) => {
      if (damaged) {
        return `${what}: ${damaged.dir}, the newest one, is damaged: ${damaged.problem}`;
      }
      return at === undefined
        ? `${what}: never made`
        : `${what}: the newest good copy is ${hours(o.now - at)} old`;
    });
  return {
    at: rows[0]?.at ?? (rows[0]?.damaged ? "damaged" : "never"),
    problems: sends ? problems : [...problems, NOT_SENT],
  };
}

// The tag says the version and the commit. The rest of the name is the same.
export const version = (image: string | null): string =>
  /:(?<tag>[\w.-]+)(?:@|$)/u.exec(image ?? "")?.groups?.tag ?? image ?? "-";

async function look(
  slug: string,
  root: string,
  containers: Container[],
  limits: Limits,
  d: Deps
): Promise<InstallationStatus> {
  const limit = d.limitMs ?? LIMIT;
  const time = AbortSignal.timeout(limit);
  const run = d.docker(AbortSignal.any([d.signal, time]));
  const layout = layoutOf(root, slug);
  // An update that stopped halfway is ended by its own command, and new-client
  // refuses it.
  const updating = existsSync(layout.update);
  const again = `Run: npm run ${updating ? "update" : "new-client"} -- ${slug}${rootFlag(root)}`;
  const server = pick(containers, `popos-${slug}`, "server");
  const database = pick(containers, `popos-${slug}`, "database");
  const status: InstallationStatus = {
    backupAt: null,
    database: database?.said ?? "missing",
    databaseBytes: null,
    image: server?.image ?? null,
    problems: [],
    replies: null,
    server: server?.said ?? "missing",
    slug,
    url: null,
  };
  // What can't be read is a problem of this one, and the rest is still shown.
  const check = async (
    what: string,
    fn: () => Promise<string[]> | string[]
  ): Promise<string[]> => {
    try {
      return await fn();
    } catch (error) {
      d.signal.throwIfAborted();
      return [`${what}: ${whyNot(error, time, limit)}`];
    }
  };

  const seen = (["server", "database"] as const)
    .filter((what) => status[what] !== HEALTHY)
    .map((what) => `${what}: ${status[what]}`);
  if (updating) {
    seen.unshift(
      `update: under way, or one that did not finish. If it is not running: npm run update -- ${slug}${rootFlag(root)}`
    );
  }
  let settings: Env = {};
  const unset = await check("settings", () => {
    if (!existsSync(layout.settings)) {
      return [`settings: ${layout.settings} is missing or can't be reached`];
    }
    settings = readEnv(layout.settings);
    return settings.POPOS_INSTALLED === "yes"
      ? []
      : [`never finished. ${again}`];
  });
  status.url = settings.POPOS_URL ?? null;
  if (unset.length > 0) {
    status.problems = [...unset, ...seen];
    return status;
  }

  const asked = settings.POPOS_IMAGE;
  if (server && asked !== undefined && server.image !== asked) {
    seen.push(
      `version: runs ${version(server.image)}, and its settings say ${version(asked)}. ${again}`
    );
  }
  const found = await Promise.all([
    check("database", async () => {
      if (database?.said !== HEALTHY) {
        return [];
      }
      const { bytes, replies } = await countsOf(run, database.id);
      Object.assign(status, { databaseBytes: bytes, replies });
      return replies.oldestMs > STUCK
        ? [
            `replies: one has waited ${Math.round(replies.oldestMs / MINUTE)} minutes for its agent`,
          ]
        : [];
    }),
    check("site", async () => {
      const why = await siteProblem(run, d, { containers, layout, settings });
      return why === undefined ? [] : [`site: ${status.url ?? "-"}: ${why}`];
    }),
    check("backup", () => {
      const { at, problems } = backupProblems(slug, root, {
        maxHours: limits.maxHours,
        now: d.now(),
      });
      status.backupAt = at;
      return problems;
    }),
  ]);
  status.problems = [...seen, ...found.flat()];
  return status;
}

// Every folder with an installation's name counts, or one that lost its
// settings would leave the report without a word.
function foldersIn(root: string): string[] {
  const installed = slugsIn(root);
  return (existsSync(root) ? readdirSync(root, { withFileTypes: true }) : [])
    .filter(
      (entry) =>
        installed.includes(entry.name) ||
        (isSlug(entry.name) && !entry.isFile())
    )
    .map(({ name }) => name);
}

export async function hostStatus(
  given: string,
  limits: Limits,
  d: Deps
): Promise<HostStatus> {
  const root = checkRoot(given);
  const slugs = foldersIn(root);
  if (slugs.length === 0) {
    // A monitor pointed at the wrong folder must not say that all is well.
    throw new Error(`There is no installation in ${root}`);
  }
  const limit = d.limitMs ?? LIMIT;
  const time = AbortSignal.timeout(limit);
  const run = d.docker(AbortSignal.any([d.signal, time]));
  let containers: Container[];
  try {
    containers = await containersOn(run);
  } catch (error) {
    d.signal.throwIfAborted();
    throw time.aborted
      ? new Error(`Docker: ${whyNot(error, time, limit)}`, { cause: error })
      : error;
  }
  const flag = rootFlag(root);
  const problems = readdirSync(root)
    .filter((name) => name.startsWith("_restoring-"))
    .map(
      (name) =>
        `a restore of ${name.slice("_restoring-".length)} did not finish. Run npm run restore again${flag && `, with${flag}`}`
    );
  let disk: HostStatus["disk"] = null;
  try {
    disk = await diskOf(run, containers, slugs);
    if (!disk) {
      problems.push("disk: not measured");
    }
  } catch (error) {
    d.signal.throwIfAborted();
    problems.push(`disk: ${whyNot(error, time, limit)}`);
  }
  if (disk && disk.freeBytes * 100 < disk.totalBytes * limits.minFree) {
    problems.push(`disk: ${diskLine(disk)}`);
  }
  const installations = await Promise.all(
    slugs.map(async (slug) => await look(slug, root, containers, limits, d))
  );
  return { checkedAt: d.now(), disk, installations, problems };
}

function table(rows: string[][]): string[] {
  const widths = (rows[0] ?? []).map((_, column) =>
    Math.max(...rows.map((row) => row[column]?.length ?? 0))
  );
  return rows.map((row) =>
    row
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join("  ")
      .trimEnd()
  );
}

export const wellIs = (host: HostStatus): boolean =>
  host.problems.length === 0 &&
  host.installations.every((one) => one.problems.length === 0);

function backupAge(at: InstallationStatus["backupAt"], now: number): string {
  if (at === null) {
    return "unknown";
  }
  return typeof at === "string" ? at : `${hours(now - at)} ago`;
}

export function report(host: HostStatus): string[] {
  const rows = host.installations.map((one) => [
    one.slug,
    version(one.image),
    one.server,
    one.databaseBytes === null
      ? one.database
      : `${one.database}, ${gigabytes(one.databaseBytes)}`,
    one.replies
      ? `${one.replies.waiting} waiting, ${one.replies.running} running`
      : "unknown",
    backupAge(one.backupAt, host.checkedAt),
    one.url ?? "unknown",
  ]);
  const wrong = [
    ...host.problems.map((what) => `PROBLEM ${what}`),
    ...host.installations.flatMap(({ problems, slug }) =>
      problems.map((what) => `PROBLEM ${slug}: ${what}`)
    ),
  ];
  return [
    ...table([
      [
        "INSTALLATION",
        "VERSION",
        "SERVER",
        "DATABASE",
        "REPLIES",
        "BACKUP",
        "ADDRESS",
      ],
      ...rows,
    ]),
    `Disk: ${host.disk ? diskLine(host.disk) : "not measured"}`,
    ...(wrong.length > 0 ? wrong : ["Nothing is wrong"]),
  ];
}

export function parseOptions(
  args: string[]
): Limits & { json: boolean; root: string } {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        json: { type: "boolean" },
        "max-hours": { type: "string" },
        "min-free": { type: "string" },
        root: { type: "string" },
      },
    }));
  } catch (error) {
    throw new UsageError(saying(error), { cause: error });
  }
  const maxHours = Number(values["max-hours"] ?? 24);
  if (!(maxHours > 0)) {
    throw new UsageError("--max-hours must be a number of hours");
  }
  const minFree = Number(values["min-free"] ?? 10);
  if (!(minFree >= 0 && minFree < 100)) {
    throw new UsageError("--min-free must be a percentage below 100");
  }
  return {
    json: values.json === true,
    maxHours,
    minFree,
    root: values.root ?? defaultRoot(),
  };
}

async function main(signal: AbortSignal): Promise<boolean> {
  const options = parseOptions(process.argv.slice(2));
  const host = await hostStatus(options.root, options, {
    docker: dockerUntil,
    now: Date.now,
    signal,
    site: askHttps,
  });
  console.log(
    options.json ? JSON.stringify(host, null, 2) : report(host).join("\n")
  );
  return wellIs(host);
}

if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === import.meta.filename
) {
  await command(USAGE, main);
}
