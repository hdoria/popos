// Moves installations to another version, one at a time, and back by itself when
// that version doesn't work (docs/new-client.md, "Move to another version").
// The site is closed from the copy of the database until the new version has
// answered. So nobody writes to a version that may not stay, and going back
// loses nothing. update.json says how far it got: a run that was killed is
// finished by the next one.
//   npm run update -- acme --dry-run
//   npm run update -- acme globex
import { existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

import { syncDirectory } from "../src/core/postgres/revocations";
import { output, start } from "./age";
import { command, runBackup } from "./backup";
import {
  checkBrand,
  checkRoot,
  checkSlug,
  closedText,
  DATABASE,
  dropHalf,
  layoutOf,
  MIGRATION_ROLE,
  networkName,
  proxyAt,
  readEnv,
  readIdentity,
  rolesSql,
  setEnv,
  siteText,
  slugsIn,
  takeTurn,
  writeFile,
} from "./installation";
import type { Env, Layout, Tls } from "./installation";
import { gigabytes, version } from "./installations";
import {
  askHttps,
  buildImage,
  checkHost,
  chooseImage,
  composeIn,
  containersOf,
  defaultRoot,
  dockerEnv,
  dockerUntil,
  install,
  lines,
  networksOn,
  REPO,
  rootFlag,
  UP,
  UsageError,
} from "./new-client";
import type { Docker } from "./new-client";

export const USAGE = `Usage: npm run update -- <slug> [<slug> ...] [options]
       npm run update -- --all [options]

Moves each installation to another version: copies it, closes its site, starts the new version and opens the site once
it answers. When it doesn't, the version and the database from before come back. One at a time, and the next only
when the one before works.

  --all             every installation, in the order of their names
  --image <ref>     this image instead of one built from this checkout
  --wait <seconds>  how long answers under way may take to end (60)
  --dry-run         check everything and say what would change; change nothing
  --root <folder>   where installations keep their files (~/.config/popos/installations)`;

// The database as it was, beside the one the new version changes, and what
// becomes of that one when it is put back.
export const BEFORE = `${DATABASE}_before`;
const FAILED = `${DATABASE}_failed`;

// psql runs what it has when its input ends, and both names start with the one
// in use. Inside quotes, a name that was cut short is refused.
const drop = (name: string): string =>
  `DROP DATABASE IF EXISTS "${name}" WITH (FORCE);`;
const LET_IN = `ALTER DATABASE ${DATABASE} ALLOW_CONNECTIONS true;`;
const KEEP_OUT = [
  `ALTER DATABASE ${DATABASE} ALLOW_CONNECTIONS false;`,
  `SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE datname = '${DATABASE}';`,
];

export const FORGET = [drop(BEFORE), drop(FAILED)];
// Said at the end, so only a run of all of them answers with it: an exit code
// alone doesn't, and a copy from an earlier run could be there still.
export const COPIED = "copied";
// Run one after the other as the superuser, from another database: PostgreSQL
// copies and renames only one that nobody is connected to.
export const SET_ASIDE = [
  ...KEEP_OUT,
  ...FORGET,
  `CREATE DATABASE ${BEFORE} OWNER ${MIGRATION_ROLE} TEMPLATE ${DATABASE} STRATEGY FILE_COPY ALLOW_CONNECTIONS false;`,
  // A copy doesn't bring who may connect, and each WhatsApp number has a login
  // of its own (src/core/postgres/whatsapp-session.ts).
  `DO $$ DECLARE who regrole; BEGIN FOR who IN SELECT a.grantee FROM pg_database d, aclexplode(d.datacl) a WHERE d.datname = '${DATABASE}' AND a.privilege_type = 'CONNECT' AND a.grantee <> 0 LOOP EXECUTE format('GRANT CONNECT ON DATABASE ${BEFORE} TO %s', who); END LOOP; END $$;`,
  LET_IN,
  `SELECT '${COPIED}';`,
];
export const IS_ASIDE = `SELECT count(*) FROM pg_database WHERE datname = '${BEFORE}';`;
// Both names change at once, so a run that is killed finds it aside or already
// back, and never halfway.
export const PUT_BACK = [
  ...KEEP_OUT,
  "BEGIN;",
  `ALTER DATABASE ${DATABASE} RENAME TO ${FAILED};`,
  `ALTER DATABASE ${BEFORE} RENAME TO ${DATABASE};`,
  "COMMIT;",
  LET_IN,
];
// For when the database in use is the one from before.
export const LEAVE = [LET_IN];

export interface Deps {
  // `signal` ends what it runs. Going back is not ended by what ended the change.
  docker: (signal?: AbortSignal) => Docker;
  // True when the copy is also off this host.
  backup: (slug: string, root: string) => Promise<boolean>;
  // The last lines of a container, on both of its outputs.
  logs: (container: string) => Promise<string>;
  now: () => number;
  say: (line: string) => void;
  signal: AbortSignal;
  site: typeof askHttps;
  // How long a new server has to stay up before anyone is let in, and how long
  // to wait between two looks at something.
  settleMs: number;
  lookMs: number;
}

export interface Options {
  all: boolean;
  dryRun: boolean;
  image?: string;
  root: string;
  slugs: string[];
  waitSeconds: number;
}

// What is under way. Before "trying", the database is only the old version's.
// From "open" on, people write to the new one.
interface Under {
  from: string;
  step: "closing" | "trying" | "open";
  to: string;
}

type Compose = ReturnType<typeof composeIn>;

// One installation, and how to reach it.
interface One {
  client: Compose;
  domain: string;
  layout: Layout;
  proxy: Compose;
  proxySettings: ReturnType<typeof proxyAt>;
  psql: (sql: string | string[], database?: string) => Promise<string>;
  run: Docker;
  settings: Env;
  slug: string;
  tls: Tls;
}

const saying = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function reach(slug: string, root: string, run: Docker): One {
  const layout = layoutOf(root, slug);
  const settings = readEnv(layout.settings);
  const proxySettings = proxyAt(readEnv(layout.proxySettings));
  const client = composeIn(run, "compose.yaml", layout.settings);
  return {
    client,
    domain: settings.POPOS_DOMAIN ?? "",
    layout,
    proxy: composeIn(run, "proxy.yaml", layout.proxySettings),
    proxySettings,
    psql: async (sql, database = "postgres") =>
      await client(
        [
          "exec",
          "-T",
          "database",
          "psql",
          "-v",
          "ON_ERROR_STOP=1",
          "-X",
          "-A",
          "-t",
          "-q",
          "-U",
          "postgres",
          "-d",
          database,
        ],
        [sql, ""].flat().join("\n")
      ),
    run,
    settings,
    slug,
    // Its own authority signs for a private network and behind a tunnel.
    tls:
      proxySettings.tunnel || settings.POPOS_TLS === "internal"
        ? "internal"
        : "public",
  };
}

const STEPS = new Set<unknown>(["closing", "trying", "open"]);

const isUnder = (read: unknown): read is Under =>
  typeof read === "object" &&
  read !== null &&
  "from" in read &&
  typeof read.from === "string" &&
  "to" in read &&
  typeof read.to === "string" &&
  "step" in read &&
  STEPS.has(read.step);

function underWay(layout: Layout): Under | undefined {
  if (!existsSync(layout.update)) {
    return undefined;
  }
  let read: unknown;
  try {
    read = JSON.parse(readFileSync(layout.update, "utf-8"));
  } catch {
    // Said below, with what else is wrong with it.
  }
  if (!isUnder(read)) {
    throw new Error(
      `${layout.update} is damaged, so nothing says how far the update got. Nothing was changed`
    );
  }
  return read;
}

// On the disk before the next step: one that the power took back would send a
// database that people wrote on to the version from before.
function mark(layout: Layout, under: Under): void {
  writeFile(layout.update, `${JSON.stringify(under)}\n`);
  syncDirectory(layout.dir);
}

function keepImage({ layout }: One, image: string): void {
  writeFile(
    layout.settings,
    setEnv(readFileSync(layout.settings, "utf-8"), { POPOS_IMAGE: image })
  );
}

// On the disk before what comes next: one that the power took back would let
// people into a version that may not stay. The proxy has it by then, so a disk
// that fails doesn't keep the site closed.
async function serve(one: One, text: string): Promise<void> {
  writeFile(one.layout.site, text, 0o644);
  await one.proxy([
    "exec",
    "-T",
    "caddy",
    "caddy",
    "reload",
    "--config",
    "/etc/caddy/Caddyfile",
  ]);
  syncDirectory(path.dirname(one.layout.site));
}

async function close(one: One): Promise<void> {
  const { domain, settings, tls } = one;
  await serve(one, closedText(domain, tls, settings.POPOS_LOCALE ?? ""));
}

async function open(one: One): Promise<void> {
  const { domain, proxySettings, slug, tls } = one;
  await serve(one, siteText(slug, domain, tls, proxySettings.tunnel));
}

// "0 healthy" for a server that never fell since it started.
async function stateOf(one: One): Promise<string> {
  const [id = ""] = lines(await one.client(["ps", "--quiet", "server"]));
  return id
    ? await one.run([
        "inspect",
        "--format",
        "{{.RestartCount}} {{.State.Health.Status}}",
        id,
      ])
    : "missing";
}

const brandOf = (one: One): string =>
  checkBrand(one.settings.POPOS_BRAND_DIR ?? "", REPO).name;

// Asked from the proxy, the way a visitor's request comes, with the site still
// closed to visitors.
async function answers(one: One): Promise<boolean> {
  const said = await one.proxy([
    "exec",
    "-T",
    "caddy",
    "wget",
    "-q",
    "-T",
    "10",
    "-O",
    "-",
    "--header",
    `Host: ${one.domain}`,
    `http://popos-${one.slug}:7337/brand.json`,
  ]);
  const brand: unknown = JSON.parse(said);
  return (
    typeof brand === "object" &&
    brand !== null &&
    "name" in brand &&
    brand.name === brandOf(one)
  );
}

async function startServer(one: One, image: string, d: Deps): Promise<void> {
  keepImage(one, image);
  await one.client([...UP, "server"]);
  // One that falls soon after it said it was healthy is not.
  await sleep(d.settleMs);
  const state = await stateOf(one);
  if (state !== "0 healthy") {
    throw new Error(`the server did not stay up (${state})`);
  }
  if (!(await answers(one))) {
    throw new Error("the server answered with another brand");
  }
}

const RUNNING = "SELECT count(*) FROM agent_replies WHERE status = 'running';";

// Waits for the answers under way, and gives how many were left.
async function drain(one: One, waitSeconds: number, d: Deps): Promise<number> {
  const until = d.now() + waitSeconds * 1000;
  const look = async (): Promise<number> => {
    const left = Number(await one.psql(RUNNING, DATABASE));
    if (left === 0 || d.now() >= until) {
      return left;
    }
    await sleep(d.lookMs, undefined, { signal: d.signal });
    return await look();
  };
  return await look();
}

async function finish(one: One): Promise<void> {
  await open(one);
  await one.psql(FORGET);
  rmSync(one.layout.update);
  syncDirectory(one.layout.dir);
}

const staying = (why: string, slug: string, root: string, to: string): string =>
  `${why}\n${slug} stays on ${version(to)}, which works, but its site may still be closed. Once that is solved, run: npm run update -- ${slug}${rootFlag(root)}`;

// The new version works, so whatever fails from here on doesn't undo it.
async function settle(one: One, root: string, under: Under): Promise<void> {
  try {
    // Again, since the run that wrote it may have ended before it was on the
    // disk, and nobody is let in without it.
    mark(one.layout, under);
    await finish(one);
  } catch (error) {
    throw new Error(staying(saying(error), one.slug, root, under.to), {
      cause: error,
    });
  }
}

// A run killed while it kept a log left part of one, which can hold the
// company's data. Nothing waits for this to work either.
function dropHalfLog(slug: string, root: string, say: Deps["say"]): void {
  try {
    dropHalf(layoutOf(root, slug).updateLog);
  } catch (error) {
    say(
      `${slug}: WARNING: what a run that was cut short left could not be removed: ${saying(error)}`
    );
  }
}

// Only to know why later, so going back doesn't wait for it to work.
async function keepLog(one: One, id: string, d: Deps): Promise<boolean> {
  try {
    writeFile(one.layout.updateLog, await d.logs(id));
    return true;
  } catch (error) {
    d.say(
      `${one.slug}: WARNING: what the server said could not be kept: ${saying(error)}`
    );
    return false;
  }
}

// Only once the database in use is the one from before, which may need the room
// as it starts. It is tried again after the site opens, so nothing waits for it.
async function freeRoom(one: One, d: Deps): Promise<void> {
  try {
    await one.psql(FORGET);
  } catch (error) {
    d.say(
      `${one.slug}: WARNING: the database of the version that failed could not be removed yet: ${saying(error)}`
    );
  }
}

// The version and the database from before. What stopped the change doesn't
// stop this.
async function goBack(
  slug: string,
  root: string,
  why: string,
  d: Deps
): Promise<void> {
  const one = reach(slug, root, d.docker());
  const under = underWay(one.layout);
  if (!under) {
    throw new Error(why);
  }
  // From here on the next run lets people in, whatever failed in this one.
  if (under.step === "open") {
    throw new Error(staying(why, slug, root, under.to));
  }
  d.say(`${slug}: ${why}`);
  d.say(`${slug}: going back to ${version(under.from)}`);
  const again = `npm run update -- ${slug}${rootFlag(root)}`;
  // Not when only the version from before has run, or runs again already.
  const tried = one.settings.POPOS_IMAGE === under.to;
  let kept = false;
  try {
    const [id = ""] = lines(
      await one.client(["ps", "--all", "--quiet", "server"])
    );
    if (id && tried) {
      kept = await keepLog(one, id, d);
    }
    await one.client(["stop", "server"]);
    await one.client([...UP, "database"]);
    const aside = under.step === "trying" ? await one.psql(IS_ASIDE) : "0";
    // Taken for a no, anything else would remove the only good one.
    if (aside !== "0" && aside !== "1") {
      throw new Error(`PostgreSQL did not say whether ${BEFORE} is there`);
    }
    await one.psql(aside === "1" ? PUT_BACK : LEAVE);
    // An exit code alone doesn't say that it ran, and what comes next removes
    // whatever still has the name of the one from before.
    if (aside === "1" && (await one.psql(IS_ASIDE)) !== "0") {
      throw new Error(`PostgreSQL did not say that ${BEFORE} was put back`);
    }
    await freeRoom(one, d);
    await one.psql(rolesSql(readIdentity(one.layout.identity)));
    await startServer(one, under.from, d);
    await finish(one);
  } catch (error) {
    throw new Error(
      `${saying(error)}\nGoing back did not end either. The site of ${slug} may be closed, and its data from before the update is kept. Once that is solved, run: ${again}`,
      { cause: error }
    );
  }
  d.say(
    `${slug}: back on ${version(under.from)}, and its site is open. Nobody was let into ${version(under.to)}, so nothing that someone wrote is lost`
  );
  if (kept) {
    d.say(`${slug}: what the server said is in ${one.layout.updateLog}`);
  }
}

// Ends what a killed run left. False when that was going back.
async function recover(slug: string, root: string, d: Deps): Promise<boolean> {
  const one = reach(slug, root, d.docker(d.signal));
  const under = underWay(one.layout);
  if (!under) {
    return true;
  }
  if (under.step !== "open") {
    await goBack(
      slug,
      root,
      `the update to ${version(under.to)} was cut short`,
      d
    );
    return false;
  }
  await one.client([...UP, "server"]);
  await settle(one, root, under);
  d.say(`${slug}: finished the update to ${version(under.to)}`);
  return true;
}

const has = async (run: Docker, image: string): Promise<boolean> => {
  try {
    await run(["image", "inspect", "--format", "{{.Id}}", image]);
    return true;
  } catch {
    return false;
  }
};

const FREE = 1_000_000_000;
const SERVER_VERSION = "SHOW server_version_num;";

function noted(): void {
  // What new-client would do is not what is asked here.
}

// The next version answers on this network, and so does this one once it starts
// again. An installation from before each had its own still answers on the one it
// shares, and only new-client moves it.
async function checkNetwork(one: One, root: string): Promise<void> {
  const { proxySettings, run, slug } = one;
  const name = networkName(slug);
  const networks = await networksOn(run);
  const network = networks.find((n) => n.name === name);
  const isOn = async (project: string, service: string): Promise<boolean> => {
    const containers = await containersOf(run, project, service);
    const running = containers.filter((container) => container.running);
    return (
      running.length > 0 &&
      running.every(({ on }) => on.get(name) === network?.id)
    );
  };
  if (
    !network ||
    !(await isOn(`popos-${slug}`, "server")) ||
    !(await isOn(proxySettings.name, "caddy"))
  ) {
    throw new Error(
      `its server and the proxy are not both on the network ${name}, where the next version answers. Run this first: npm run new-client -- ${slug}${rootFlag(root)}`
    );
  }
}

// The PostgreSQL that this checkout brings.
const postgresOf = async (one: One): Promise<string> =>
  lines(await one.client(["config", "--images"])).find((image) =>
    /(?:^|\/)postgres:/u.test(image)
  ) ?? "";

// PostgreSQL opens only the files of its own major version, so neither version
// of the server would have a database.
async function checkPostgres(one: One): Promise<void> {
  const image = await postgresOf(one);
  const next = /postgres:(?<major>\d+)/u.exec(image)?.groups?.major;
  const now = Math.floor(Number(await one.psql(SERVER_VERSION)) / 10_000);
  if (Number(next) !== now) {
    throw new Error(
      `its database runs on PostgreSQL ${now} and this checkout brings ${next ?? "another"}, which can't open it`
    );
  }
}

// The copy, and room for what the new version writes.
async function checkRoom(one: One): Promise<void> {
  const bytes = Number(
    await one.psql(`SELECT pg_database_size('${DATABASE}');`)
  );
  const disk = lines(
    await one.client([
      "exec",
      "-T",
      "database",
      "df",
      "-P",
      "-k",
      "/var/lib/postgresql",
    ])
  ).at(-1);
  const free = Number(disk?.split(/\s+/u)[3]) * 1024;
  if (!(free >= bytes + FREE)) {
    throw new Error(
      `the copy of its database takes ${gigabytes(bytes)}, and ${gigabytes(free)} are free. It needs ${gigabytes(FREE)} more than the copy`
    );
  }
}

// Everything that can be known before anything stops.
async function check(one: One, root: string, to: string): Promise<void> {
  const { run, settings, slug } = one;
  const from = settings.POPOS_IMAGE ?? "";
  // The checkout can ask for a setting that this one was made without.
  await one.client(["config", "--quiet"]);
  await install({ build: false, dryRun: true, image: to, root, slug }, root, {
    docker: run,
    say: noted,
  });
  const state = await stateOf(one);
  if (!state.endsWith(" healthy")) {
    throw new Error(
      `its server is not healthy now (${state}), so there is no version to go back to. See why first, or move it without a way back: npm run new-client -- ${slug} --image ${to}${rootFlag(root)}`
    );
  }
  await checkNetwork(one, root);
  // Asked now, so a proxy that is down isn't taken for a version that fails.
  if (!(await answers(one))) {
    throw new Error("its server answers now with another brand");
  }
  if (!(await has(run, from))) {
    throw new Error(
      `the image it runs, ${from}, is no longer on this host, so it could not go back to it`
    );
  }
  await checkPostgres(one);
  await checkRoom(one);
}

// Puts an image on this host while the sites are open.
async function bring(
  run: Docker,
  image: string,
  o: { build: boolean; dryRun: boolean; say: Deps["say"] }
): Promise<void> {
  if (o.dryRun) {
    o.say(
      `${image} is not on this host yet: it would be ${o.build ? "built from this checkout" : "downloaded"} first`
    );
    return;
  }
  o.say(
    `${o.build ? "Building" : "Downloading"} ${image}, with the sites open`
  );
  await (o.build
    ? buildImage(run, image)
    : run(["pull", image], { show: true }));
}

// The new version and the way back both start the database with this checkout's
// image, and Compose would download it with the site closed.
async function bringPostgres(
  one: One,
  dryRun: boolean,
  say: Deps["say"]
): Promise<void> {
  const image = await postgresOf(one);
  if (!(await has(one.run, image))) {
    await bring(one.run, image, { build: false, dryRun, say });
  }
}

async function siteProblem(one: One, d: Deps): Promise<string | undefined> {
  const ca =
    one.tls === "internal"
      ? await one.proxy([
          "exec",
          "-T",
          "caddy",
          "cat",
          "/data/caddy/pki/authorities/local/root.crt",
        ])
      : undefined;
  const { https } = one.proxySettings;
  return await d.site({ ...https, ca, domain: one.domain, name: brandOf(one) });
}

async function change(
  one: One,
  root: string,
  to: string,
  o: { d: Deps; waitSeconds: number }
): Promise<boolean> {
  const { d } = o;
  const { layout, settings, slug } = one;
  const from = settings.POPOS_IMAGE ?? "";
  const letIn: Under = { from, step: "open", to };
  const closedAt = d.now();
  mark(layout, { from, step: "closing", to });
  try {
    await close(one);
    d.say(`${slug}: site closed`);
    const left = await drain(one, o.waitSeconds, d);
    await one.client(["stop", "server"]);
    if (left > 0) {
      d.say(
        `${slug}: ${left === 1 ? "1 answer was" : `${left} answers were`} cut short. The conversation says so`
      );
    }
    // The new version changes the one in use, so it starts only beside a copy.
    if (lines(await one.psql(SET_ASIDE)).at(-1) !== COPIED) {
      throw new Error(`PostgreSQL did not say that ${DATABASE} was copied`);
    }
    d.say(`${slug}: database copied`);
    mark(layout, { from, step: "trying", to });
    await startServer(one, to, d);
    d.signal.throwIfAborted();
    mark(layout, letIn);
  } catch (error) {
    await goBack(slug, root, saying(error), d);
    return false;
  }
  // From here on people write to it, so it stays.
  await settle(one, root, letIn);
  d.say(
    `${slug}: now on ${version(to)}, was ${version(from)}. Its site was closed for ${Math.ceil((d.now() - closedAt) / 1000)} seconds`
  );
  const problem = await siteProblem(one, d);
  if (problem !== undefined) {
    d.say(
      `${slug}: the new version runs, but ${settings.POPOS_URL ?? one.domain} does not answer: ${problem}`
    );
  }
  return problem === undefined;
}

async function keepCopy(one: One, root: string, d: Deps): Promise<void> {
  const { layout, slug } = one;
  if (!existsSync(path.join(layout.dir, "backup.env"))) {
    d.say(
      `${slug}: WARNING: it has no backups (docs/backup.md). Only the copy that this makes beside its database, which goes once the new version works`
    );
    return;
  }
  if (!(await d.backup(slug, root))) {
    d.say(`${slug}: WARNING: not every copy has left this host`);
  }
}

async function updateOne(
  slug: string,
  root: string,
  to: string,
  o: { d: Deps; dryRun: boolean; waitSeconds: number }
): Promise<boolean> {
  const { d } = o;
  if (o.dryRun && existsSync(layoutOf(root, slug).update)) {
    d.say(`${slug}: an update did not finish. The next run ends it first`);
    return false;
  }
  if (!o.dryRun) {
    dropHalfLog(slug, root, d.say);
  }
  if (!(await recover(slug, root, d))) {
    return false;
  }
  const one = reach(slug, root, d.docker(d.signal));
  const from = one.settings.POPOS_IMAGE ?? "";
  if (from === to) {
    d.say(`${slug}: already on ${version(to)}`);
    return true;
  }
  try {
    await check(one, root, to);
    await bringPostgres(one, o.dryRun, d.say);
    if (o.dryRun) {
      d.say(
        `${slug}: would go from ${version(from)} to ${version(to)}. Everything checks out`
      );
      return true;
    }
    await keepCopy(one, root, d);
    // The encrypted copy can be on the same disk.
    await checkRoom(one);
  } catch (error) {
    d.signal.throwIfAborted();
    d.say(`${slug}: not touched, ${saying(error)}`);
    return false;
  }
  return await change(one, root, to, o);
}

// The first that doesn't end well leaves the others as they are.
async function inTurn(
  slugs: string[],
  fn: (slug: string) => Promise<boolean>,
  say: Deps["say"]
): Promise<boolean> {
  const [slug, ...rest] = slugs;
  if (slug === undefined) {
    return true;
  }
  if (await fn(slug)) {
    return await inTurn(rest, fn, say);
  }
  if (rest.length > 0) {
    say(`Not touched, since ${slug} did not end well: ${rest.join(", ")}`);
  }
  return false;
}

async function getImage(o: Options, d: Deps): Promise<string> {
  const run = d.docker(d.signal);
  const { build, image } = await chooseImage(run, o.image, undefined);
  if (build || !(await has(run, image))) {
    await bring(run, image, { build, dryRun: o.dryRun, say: d.say });
  }
  return image;
}

// True when every installation asked for runs the version and answers.
export async function update(o: Options, d: Deps): Promise<boolean> {
  await checkHost(d.docker(d.signal));
  const root = checkRoot(o.root);
  const there = slugsIn(root)
    .filter(
      (slug) => readEnv(layoutOf(root, slug).settings).POPOS_INSTALLED === "yes"
    )
    .toSorted();
  const slugs = o.all ? there : [...new Set(o.slugs)];
  const unknown = slugs.filter((slug) => !there.includes(slug));
  if (unknown.length > 0 || slugs.length === 0) {
    throw new Error(
      `There is no finished installation ${unknown.join(", ")}${unknown.length > 0 ? " " : ""}in ${root}`
    );
  }
  const work = async (): Promise<boolean> => {
    const to = await getImage(o, d);
    return await inTurn(
      slugs,
      async (slug) => await updateOne(slug, root, to, { ...o, d }),
      d.say
    );
  };
  if (o.dryRun) {
    return await work();
  }
  const done = takeTurn(root);
  try {
    return await work();
  } finally {
    done();
  }
}

export function parseOptions(args: string[]): Options {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      args,
      options: {
        all: { default: false, type: "boolean" },
        "dry-run": { default: false, type: "boolean" },
        image: { type: "string" },
        root: { type: "string" },
        wait: { type: "string" },
      },
    });
  } catch (error) {
    throw new UsageError(saying(error), { cause: error });
  }
  const { positionals, values } = parsed;
  if (values.all === positionals.length > 0) {
    throw new UsageError("Give the installations by name, or --all");
  }
  const waitSeconds = Number(values.wait ?? 60);
  if (!(waitSeconds >= 0 && waitSeconds <= 3600)) {
    throw new UsageError("--wait must be a number of seconds, up to 3600");
  }
  if (
    values.image !== undefined &&
    !/^[a-zA-Z0-9][\w./:@-]*$/u.test(values.image)
  ) {
    throw new UsageError("--image must be an image reference");
  }
  return {
    all: values.all,
    dryRun: values["dry-run"],
    root: values.root ?? defaultRoot(),
    slugs: positionals.map(checkSlug),
    waitSeconds,
    ...(values.image === undefined ? {} : { image: values.image }),
  };
}

async function main(signal: AbortSignal): Promise<boolean> {
  const env = dockerEnv(process.env);
  return await update(parseOptions(process.argv.slice(2)), {
    backup: async (slug, root) =>
      await runBackup(slug, root, {
        docker: dockerUntil(signal),
        env,
        now: Date.now,
        say: console.log,
        signal,
      }),
    docker: dockerUntil,
    logs: async (container) => {
      const said = await output(
        start(
          "sh",
          ["-c", 'docker logs --tail 200 "$1" 2>&1', "sh", container],
          AbortSignal.timeout(20_000),
          env
        )
      );
      return said.toString();
    },
    lookMs: 1000,
    now: Date.now,
    say: console.log,
    settleMs: 10_000,
    signal,
    site: askHttps,
  });
}

if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === import.meta.filename
) {
  await command(USAGE, main);
}
