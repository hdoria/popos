// One command for the media of one company's calls on this Docker host: LiveKit
// and the voice service that controls it (docs/calls-host.md). Run again, it
// carries on from wherever the last run stopped and keeps the secrets. It never
// prints one: what PopOS needs to reach them goes to a file.
//   npm run calls-host -- acme --private-ip 100.64.0.9 --public-ip 203.0.113.7 --voice-image agentes-voice:1f10022 --dry-run
import { randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { BlockList, isIPv4 } from "node:net";
import { homedir, networkInterfaces } from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { parseArgs } from "node:util";

import {
  checkRoot,
  checkSlug,
  parsePort,
  privateDir,
  readEnv,
  setEnv,
  takeTurn,
  writeFile,
  writeOnce,
} from "./installation";
import type { Env } from "./installation";
import {
  checkHost,
  dockerUntil,
  lines,
  REPO,
  UP,
  UsageError,
} from "./new-client";
import type { Docker } from "./new-client";

const USAGE = `Usage: npm run calls-host -- <slug> --private-ip <address> --public-ip <address> --voice-image <ref> [options]

  --private-ip <address>  this host's address on the private network that PopOS reaches it by
  --public-ip <address>   the address browsers send audio and video to
  --voice-image <ref>     the voice service's image, already on this host
  --dry-run               check everything and say what would be made; write and start nothing
  --root <folder>         where this command keeps its files (~/.config/popos/calls)

Running it again keeps the secrets. The addresses and the image can be left out then.`;

const REQUEST_MS = 5000;
// Of the first ones after a start, when the voice service may still be opening.
const START_MS = 60_000;
// Of a whole run: two images may still have to come from the internet.
const RUN_MS = 20 * 60_000;

const PRIVATE = new BlockList();
for (const [net, bits] of [
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
] as const) {
  PRIVATE.addSubnet(net, bits);
}

// The addresses that Tailscale gives. A cloud gives its machines the others too,
// and reaches them from the internet by translation.
const OVERLAY = new BlockList();
OVERLAY.addSubnet("100.64.0.0", 10);
OVERLAY.addSubnet("127.0.0.0", 8);

export interface Options {
  dryRun: boolean;
  privateIp?: string;
  publicIp?: string;
  root: string;
  slug: string;
  voiceImage?: string;
}

const defaultRoot = (): string =>
  path.join(homedir(), ".config", "popos", "calls");

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export function parseOptions(argv: string[]): Options {
  const read = () =>
    parseArgs({
      allowPositionals: true,
      args: argv,
      options: {
        "dry-run": { default: false, type: "boolean" },
        "private-ip": { type: "string" },
        "public-ip": { type: "string" },
        root: { type: "string" },
        "voice-image": { type: "string" },
      },
    });
  let parsed: ReturnType<typeof read>;
  try {
    parsed = read();
  } catch (error) {
    throw new UsageError(message(error), { cause: error });
  }
  const { positionals, values } = parsed;
  const [slug] = positionals;
  if (slug === undefined || positionals.length > 1) {
    throw new UsageError("Give one slug");
  }
  const image = values["voice-image"];
  if (image !== undefined && !/^[a-zA-Z0-9][\w./:@-]*$/u.test(image)) {
    throw new UsageError("--voice-image must be an image reference");
  }
  return {
    dryRun: values["dry-run"],
    root: values.root ?? defaultRoot(),
    slug: checkSlug(slug),
    ...(values["private-ip"] === undefined
      ? {}
      : { privateIp: values["private-ip"] }),
    ...(values["public-ip"] === undefined
      ? {}
      : { publicIp: values["public-ip"] }),
    ...(image === undefined ? {} : { voiceImage: image }),
  };
}

export interface Files {
  dir: string;
  // popos.env: what goes in PopOS's own server.env.
  popos: string;
  // secrets.env: written once.
  secrets: string;
  settings: string;
}

export const filesOf = (root: string, slug: string): Files => {
  const dir = path.join(root, slug);
  return {
    dir,
    popos: path.join(dir, "popos.env"),
    secrets: path.join(dir, "secrets.env"),
    settings: path.join(dir, "settings.env"),
  };
};

// A name no installation's Compose project can have: a slug has no underscore.
export const projectOf = (slug: string): string => `popos-calls_${slug}`;

const PORTS = {
  POPOS_CALLS_SIGNAL_PORT: "7880",
  POPOS_CALLS_TCP_PORT: "7881",
  POPOS_CALLS_UDP_PORT: "7882",
  POPOS_CALLS_VOICE_PORT: "7890",
};
type Ports = typeof PORTS;

const LIMITS: Env = {
  POPOS_CALLS_LIVEKIT_MEMORY: "4g",
  POPOS_CALLS_VOICE_MEMORY: "1g",
};

export function portsIn(settings: Env): Ports {
  const at = (name: keyof Ports): string => {
    const value = settings[name] ?? PORTS[name];
    parsePort(value, name);
    // An address of its own would undo what is private and what is public, and
    // LiveKit would read a zero in front as another base.
    if (value !== String(Number(value))) {
      throw new Error(`${name} must be a port alone, such as ${PORTS[name]}`);
    }
    return value;
  };
  const ports = {
    POPOS_CALLS_SIGNAL_PORT: at("POPOS_CALLS_SIGNAL_PORT"),
    POPOS_CALLS_TCP_PORT: at("POPOS_CALLS_TCP_PORT"),
    POPOS_CALLS_UDP_PORT: at("POPOS_CALLS_UDP_PORT"),
    POPOS_CALLS_VOICE_PORT: at("POPOS_CALLS_VOICE_PORT"),
  };
  if (new Set(Object.values(ports).map(Number)).size < 4) {
    throw new Error("The four ports of the calls must be different");
  }
  return ports;
}

// `here`: the addresses this host has. LiveKit's commands go through the first
// address, so it can't be one that the internet reaches.
export function checkAddresses(
  privateIp: string,
  publicIp: string,
  here: readonly string[]
): void {
  if (!isIPv4(privateIp) || !PRIVATE.check(privateIp)) {
    throw new Error(
      `--private-ip must be an IPv4 address of a private network, such as 100.64.0.9, not "${privateIp}"`
    );
  }
  if (!here.includes(privateIp)) {
    throw new Error(
      `This host doesn't have the address ${privateIp}. Is its private network up?`
    );
  }
  if (!isIPv4(publicIp) || publicIp === "0.0.0.0") {
    throw new Error(
      `--public-ip must be the IPv4 address browsers reach this host by, not "${publicIp}"`
    );
  }
}

const addressesHere = (): string[] =>
  Object.values(networkInterfaces()).flatMap((all) =>
    (all ?? []).map((one) => one.address)
  );

const SECRETS = [
  "POPOS_CALLS_LIVEKIT_KEY",
  "POPOS_CALLS_LIVEKIT_SECRET",
  "POPOS_CALLS_VOICE_TOKEN",
];
const SETTINGS = [
  ...Object.keys(PORTS),
  ...Object.keys(LIMITS),
  "POPOS_CALLS_PRIVATE_IP",
  "POPOS_CALLS_PUBLIC_IP",
  "POPOS_CALLS_SLUG",
  "POPOS_CALLS_VOICE_IMAGE",
];

// Compose reads both files as one, so a name out of its place, such as an address
// among the secrets, would win over what was checked here.
function readNamed(file: string, names: readonly string[]): Env {
  const values = readEnv(file);
  const other = Object.keys(values).filter((name) => !names.includes(name));
  if (other.length > 0) {
    throw new Error(`${file} can't have ${other.join(" or ")}. Take it out`);
  }
  return values;
}

const secretsText = (): string =>
  [
    "# The secrets of these calls. Made once by ops/calls-host.ts and never replaced.",
    `POPOS_CALLS_LIVEKIT_KEY=popos${randomBytes(6).toString("hex")}`,
    `POPOS_CALLS_LIVEKIT_SECRET=${randomBytes(32).toString("hex")}`,
    `POPOS_CALLS_VOICE_TOKEN=${randomBytes(32).toString("hex")}`,
    "",
  ].join("\n");

const SETTINGS_HEAD = `# The settings of these calls, read by deploy/calls.yaml. No secrets here.
# Change the ports or the memory and run ops/calls-host.ts again. It rewrites the rest.
`;

// Never says what the file holds, only that it isn't what was written.
export function voiceTokenIn(file: string): string {
  const secrets = readNamed(file, SECRETS);
  const token = secrets.POPOS_CALLS_VOICE_TOKEN ?? "";
  const whole =
    /^popos[0-9a-f]{12}$/u.test(secrets.POPOS_CALLS_LIVEKIT_KEY ?? "") &&
    [token, secrets.POPOS_CALLS_LIVEKIT_SECRET ?? ""].every((secret) =>
      /^[0-9a-f]{64}$/u.test(secret)
    );
  if (!whole) {
    throw new Error(
      `${file} is damaged or was edited. Remove the containers and that file, and run this again to make new secrets`
    );
  }
  return token;
}

export interface Reach {
  livekit: string;
  token: string;
  voice: string;
}

const expected = async (
  what: string,
  asked: Promise<Response>,
  status: number
): Promise<void> => {
  const answer = await asked;
  await answer.body?.cancel();
  if (answer.status !== status) {
    throw new Error(`${what} got ${answer.status}, not ${status}`);
  }
};

// As PopOS will use them: a room of its own made, seen and closed through the
// voice service, and LiveKit's signalling refusing whoever has no credential.
export async function tryOut({ livekit, token, voice }: Reach): Promise<void> {
  const callId = `popos-check-${randomUUID()}`;
  const ask = async (
    method: string,
    where: string,
    body?: object
  ): Promise<Response> =>
    await fetch(new URL(`/v1/calls${where}`, voice), {
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-agentes-org": "popos-check",
      },
      method,
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_MS),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  await expected(
    "Making a room through the voice service",
    ask("POST", "", { callId, kind: "channel", orgId: "popos-check" }),
    204
  );
  try {
    await expected("Asking who is in it", ask("GET", `/${callId}/people`), 200);
  } finally {
    await expected("Closing it", ask("DELETE", `/${callId}`), 204);
  }
  await expected("Asking for it again", ask("GET", `/${callId}/people`), 404);
  await expected(
    "Reaching LiveKit's signalling with no credential",
    fetch(new URL("/rtc/validate", livekit), {
      signal: AbortSignal.timeout(REQUEST_MS),
    }),
    401
  );
}

export interface Deps {
  addresses?: () => string[];
  docker: Docker;
  say: (line: string) => void;
  startMs?: number;
  tryOut?: (reach: Reach) => Promise<void>;
}

const answered = async (
  reach: Reach,
  { startMs = START_MS, tryOut: attempt = tryOut }: Deps
): Promise<void> => {
  const deadline = Date.now() + startMs;
  for (;;) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- one try after the other
      await attempt(reach);
      return;
    } catch (error) {
      if (Date.now() >= deadline) {
        throw error;
      }
    }
    // oxlint-disable-next-line no-await-in-loop -- the wait between two tries
    await wait(1000);
  }
};

// The image by its content. One given with its digest can come from a registry,
// but not on a dry run, which leaves nothing on the host.
async function voiceImage(
  run: Docker,
  ref: string,
  dryRun: boolean
): Promise<string> {
  const inspect = async (): Promise<string> =>
    await run(["image", "inspect", "--format", "{{.Id}}", ref]);
  try {
    return await inspect();
  } catch (error) {
    if (!/@sha256:[0-9a-f]{64}$/u.test(ref)) {
      throw new Error(
        `The voice service's image ${ref} is not on this host. Build it here or bring it (docs/calls-host.md)`,
        { cause: error }
      );
    }
  }
  if (dryRun) {
    return `${ref}, still to be fetched`;
  }
  await run(["pull", "--quiet", ref]);
  return await inspect();
}

interface Plan {
  files: Files;
  image: string;
  ports: Ports;
  privateIp: string;
  publicIp: string;
}

// The containers that are here already must be of these files.
async function checkMade(
  slug: string,
  files: Files,
  run: Docker
): Promise<void> {
  const label = "com.docker.compose.project";
  const running = lines(
    await run([
      "ps",
      "--all",
      "--filter",
      `label=${label}=${projectOf(slug)}`,
      "--format",
      `{{.Names}}\t{{.Label "${label}.environment_file"}}`,
    ])
  ).map((line) => line.split("\t"));
  const names = running.map(([name]) => name).join(" and ");
  const made = `${names} ${running.length > 1 ? "were" : "was"} made with`;
  if (existsSync(files.secrets)) {
    voiceTokenIn(files.secrets);
    if (
      running.some(
        ([, from]) => from?.split(",").includes(files.secrets) !== true
      )
    ) {
      throw new Error(
        `${made} the files of another folder, not ${files.dir}. Use the --root they were made with, or remove them first`
      );
    }
  } else if (running.length > 0) {
    throw new Error(
      `${files.secrets} is missing, and ${made} other secrets. Use the --root they were made with, or remove them first to make new ones`
    );
  }
}

// Everything is read and checked before anything is written.
async function planOf(
  options: Options,
  files: Files,
  { addresses = addressesHere, docker: run }: Deps
): Promise<Plan> {
  const settings = readNamed(files.settings, SETTINGS);
  const privateIp = options.privateIp ?? settings.POPOS_CALLS_PRIVATE_IP;
  const publicIp = options.publicIp ?? settings.POPOS_CALLS_PUBLIC_IP;
  const ref = options.voiceImage ?? settings.POPOS_CALLS_VOICE_IMAGE;
  if (privateIp === undefined || publicIp === undefined || ref === undefined) {
    throw new UsageError(
      "The first run needs --private-ip, --public-ip and --voice-image"
    );
  }
  checkAddresses(privateIp, publicIp, addresses());
  const ports = portsIn(settings);
  await checkMade(options.slug, files, run);
  return {
    files,
    image: await voiceImage(run, ref, options.dryRun),
    ports,
    privateIp,
    publicIp,
  };
}

const sayPlan = (
  slug: string,
  { files, image, ports, privateIp, publicIp }: Plan,
  say: (line: string) => void
): void => {
  say(
    `Calls of ${slug} (${existsSync(files.secrets) ? "already here" : "new"})`
  );
  say(
    `  private     ${privateIp}, ports ${ports.POPOS_CALLS_SIGNAL_PORT} (LiveKit's signalling and commands) and ${ports.POPOS_CALLS_VOICE_PORT} (voice service), for PopOS alone${OVERLAY.check(privateIp) ? "" : ". If a cloud gave this machine that address, only the cloud's firewall keeps them from the internet"}`
  );
  say(
    `  public      ${publicIp}, ports ${ports.POPOS_CALLS_TCP_PORT}/tcp and ${ports.POPOS_CALLS_UDP_PORT}/udp, for audio and video${PRIVATE.check(publicIp) ? ". That address is of a private network: only whoever is on it hears anyone" : ""}`
  );
  say(`  voice       ${image}`);
  say(`  files       ${files.dir}`);
};

async function bringUp(options: Options, deps: Deps): Promise<void> {
  const { slug } = options;
  const { docker: run, say } = deps;
  const files = filesOf(checkRoot(options.root), slug);
  const plan = await planOf(options, files, deps);
  sayPlan(slug, plan, say);
  if (options.dryRun) {
    say(
      "Everything checks out, but whether the ports are free was not tried. Nothing was written or started (--dry-run)."
    );
    return;
  }

  privateDir(files.dir);
  writeOnce(files.secrets, secretsText);
  const settings = readEnv(files.settings);
  const before = existsSync(files.settings)
    ? readFileSync(files.settings, "utf-8")
    : SETTINGS_HEAD;
  writeFile(
    files.settings,
    setEnv(before, {
      ...LIMITS,
      ...Object.fromEntries(
        Object.entries(settings).filter(([name]) => Object.hasOwn(LIMITS, name))
      ),
      ...plan.ports,
      POPOS_CALLS_PRIVATE_IP: plan.privateIp,
      POPOS_CALLS_PUBLIC_IP: plan.publicIp,
      POPOS_CALLS_SLUG: slug,
      POPOS_CALLS_VOICE_IMAGE: plan.image,
    })
  );
  // There only while what it says is known to work.
  rmSync(files.popos, { force: true });
  say("Files ready");

  await run([
    "compose",
    "--progress",
    "quiet",
    "--env-file",
    files.settings,
    "--env-file",
    files.secrets,
    "--file",
    path.join(REPO, "deploy", "calls.yaml"),
    ...UP,
  ]);
  const reach: Reach = {
    livekit: `http://${plan.privateIp}:${plan.ports.POPOS_CALLS_SIGNAL_PORT}`,
    token: voiceTokenIn(files.secrets),
    voice: `http://${plan.privateIp}:${plan.ports.POPOS_CALLS_VOICE_PORT}`,
  };
  try {
    await answered(reach, deps);
  } catch (error) {
    throw new Error(
      `The calls are running but don't work yet. ${message(error)}. See why with: docker logs --tail 50 ${projectOf(slug)}-voice-1`,
      { cause: error }
    );
  }
  say("LiveKit and the voice service answer, and a room was made and closed");

  writeFile(
    files.popos,
    `# For PopOS's server.env. It holds the voice service's token: move it by a private way and delete the copies.
TUCANO_VOICE_URL='${reach.voice}'
TUCANO_VOICE_TOKEN='${reach.token}'
TUCANO_LIVEKIT_URL='${reach.livekit}'
`
  );
  say(
    `What PopOS needs is in ${files.popos}. Add its lines to the installation's server.env and run new-client there again`
  );
  say(
    `Browsers have to reach ${plan.publicIp} on ${plan.ports.POPOS_CALLS_TCP_PORT}/tcp and ${plan.ports.POPOS_CALLS_UDP_PORT}/udp. That was not tried from here`
  );
}

export async function callsHost(options: Options, deps: Deps): Promise<void> {
  await checkHost(deps.docker);
  const root = checkRoot(options.root);
  if (options.dryRun) {
    await bringUp(options, deps);
    return;
  }
  mkdirSync(root, { mode: 0o700, recursive: true });
  const done = takeTurn(root);
  try {
    await bringUp(options, deps);
  } finally {
    done();
  }
}

const main = async (argv: string[]): Promise<void> => {
  if (argv.some((a) => a === "--help" || a === "-h")) {
    console.log(USAGE);
    return;
  }
  const late = AbortSignal.timeout(RUN_MS);
  try {
    await callsHost(parseOptions(argv), {
      docker: dockerUntil(late),
      say: console.log,
    });
  } catch (error) {
    console.error(
      late.aborted
        ? "This took more than 20 minutes and was stopped. Run it again to carry on"
        : message(error)
    );
    if (error instanceof UsageError) {
      console.error(`\n${USAGE}`);
    }
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
};

const [, script] = process.argv;
if (script !== undefined && realpathSync(script) === import.meta.filename) {
  await main(process.argv.slice(2));
}
