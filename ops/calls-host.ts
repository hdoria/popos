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
  BRIDGE,
  bridgeText,
  bridgeTokenIn,
  checkAgentsUrl,
  KEYS,
  keysIn,
  poposListens,
  tryKeys,
} from "./calls-agents";
import type { ProviderKeys } from "./calls-agents";
import {
  checkRoot,
  checkSlug,
  dropHalf,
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
import {
  checkNames,
  checkTurnDomain,
  everyoneBut,
  lookUp,
  portTaken,
  tryTurn,
} from "./turn";
import type { Names, TurnReach } from "./turn";

const USAGE = `Usage: npm run calls-host -- <slug> --private-ip <address> --public-ip <address> --voice-image <ref> [options]

  --private-ip <address>  this host's address on the private network that PopOS reaches it by
  --public-ip <address>   the address browsers send audio and video to
  --voice-image <ref>     the voice service's image, already on this host
  --behind-cloud-firewall take a private address that a cloud may open to the internet, because its firewall doesn't
  --turn-domain <name>    also open port 443, for networks that let nothing else out; a name that leads to --public-ip, or none
  --agents <address>      give agents a voice, with the keys in agents.env; the address people open PopOS by, or none
  --dry-run               check everything and say what would be made; write and start nothing
  --root <folder>         where this command keeps its files (~/.config/popos/calls)

Running it again keeps the secrets. All but the slug can be left out then.`;

const REQUEST_MS = 5000;
// Of the first ones after a start, when the voice service may still be opening.
const START_MS = 60_000;
// Of the certificate, which an authority on the internet gives.
const CERTIFICATE_MS = 90_000;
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

// The first commit of the voice service that takes back the credentials of
// whoever it takes out.
const REVOKES = "1f10022";

// The addresses that Tailscale gives, and this host's own. A cloud gives its
// machines the other private ones, and brings the internet to them by
// translation.
const OVERLAY = new BlockList();
OVERLAY.addSubnet("100.64.0.0", 10);
OVERLAY.addSubnet("127.0.0.0", 8);

// No browser reaches these: this host, whoever is beside it, or many at once.
const NOWHERE = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["169.254.0.0", 16],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  NOWHERE.addSubnet(net, bits);
}

export interface Options {
  // PopOS's address, for the agents' program. Empty: agents have no voice.
  agentsUrl?: string;
  // Their word that nobody reaches the private address from the internet.
  behindCloudFirewall: boolean;
  dryRun: boolean;
  privateIp?: string;
  publicIp?: string;
  root: string;
  slug: string;
  turnDomain?: string;
  voiceImage?: string;
}

const defaultRoot = (): string =>
  path.join(homedir(), ".config", "popos", "calls");

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const NONE = "none";
const turnDomainIn = (name: string): string =>
  name === NONE || name === "" ? "" : checkTurnDomain(name);
const agentsUrlIn = (address: string): string =>
  address === NONE || address === "" ? "" : checkAgentsUrl(address);

export function parseOptions(argv: string[]): Options {
  const read = () =>
    parseArgs({
      allowPositionals: true,
      args: argv,
      options: {
        agents: { type: "string" },
        "behind-cloud-firewall": { default: false, type: "boolean" },
        "dry-run": { default: false, type: "boolean" },
        "private-ip": { type: "string" },
        "public-ip": { type: "string" },
        root: { type: "string" },
        "turn-domain": { type: "string" },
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
  const domain = values["turn-domain"];
  const { agents } = values;
  return {
    behindCloudFirewall: values["behind-cloud-firewall"],
    dryRun: values["dry-run"],
    root: values.root ?? defaultRoot(),
    slug: checkSlug(slug),
    ...(agents === undefined ? {} : { agentsUrl: agentsUrlIn(agents) }),
    ...(values["private-ip"] === undefined
      ? {}
      : { privateIp: values["private-ip"] }),
    ...(values["public-ip"] === undefined
      ? {}
      : { publicIp: values["public-ip"] }),
    ...(domain === undefined ? {} : { turnDomain: turnDomainIn(domain) }),
    ...(image === undefined ? {} : { voiceImage: image }),
  };
}

export interface Files {
  // agents.env: the keys of who hears and who speaks. The operator writes it.
  agents: string;
  // bridge.env: what the agents' program shows PopOS. Written once.
  bridge: string;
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
    agents: path.join(dir, "agents.env"),
    bridge: path.join(dir, "bridge.env"),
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

// What the operator may change in settings.env, beside the ports.
const LIMITS: Env = {
  POPOS_CALLS_AGENTS_CPUS: "2",
  // Such as pt-BR. Empty: the one of each person's PopOS.
  POPOS_CALLS_AGENTS_LANGUAGE: "",
  POPOS_CALLS_AGENTS_MEMORY: "2g",
  // None: one that is reached cuts the sound. For a host shared with others.
  POPOS_CALLS_LIVEKIT_CPUS: "0",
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

// `here`: the addresses this host has. `firewalled`: the one that somebody said a
// cloud's firewall keeps from the internet. LiveKit's commands go through the first
// address, so it can't be one that the internet reaches.
export function checkAddresses(
  privateIp: string,
  publicIp: string,
  here: readonly string[],
  firewalled?: string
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
  if (!OVERLAY.check(privateIp) && privateIp !== firewalled) {
    throw new Error(
      `A cloud may bring the internet to ${privateIp}. Use the address of a private network of your own, such as Tailscale's. If its firewall keeps everybody but PopOS from the two private ports, say so with --behind-cloud-firewall`
    );
  }
  if (!isIPv4(publicIp) || NOWHERE.check(publicIp)) {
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
  "POPOS_CALLS_AGENTS_URL",
  // The address that --behind-cloud-firewall was said of, and no other.
  "POPOS_CALLS_FIREWALLED_IP",
  "POPOS_CALLS_PRIVATE_IP",
  "POPOS_CALLS_PUBLIC_IP",
  "POPOS_CALLS_SLUG",
  "POPOS_CALLS_TURN_DENY",
  "POPOS_CALLS_TURN_DOMAIN",
  "POPOS_CALLS_VOICE_IMAGE",
  // The last one that worked, to go back to.
  "POPOS_CALLS_VOICE_IMAGE_WORKED",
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

const AGENTS_KEYS = Object.values(KEYS);

const SETTINGS_HEAD = `# The settings of these calls, read by deploy/calls.yaml. No secrets here.
# Change the ports, the memory or the processors and run ops/calls-host.ts again. It rewrites the rest.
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
  ...good: number[]
): Promise<Response> => {
  const answer = await asked;
  if (!good.includes(answer.status)) {
    await answer.body?.cancel();
    throw new Error(`${what} got ${answer.status}, not ${good.join(" or ")}`);
  }
  return answer;
};

// What the voice service gave. Its words stay out of what is said.
const credentialIn = async (answer: Response): Promise<string> => {
  const body: unknown = await answer.json();
  if (
    typeof body === "object" &&
    body !== null &&
    "token" in body &&
    typeof body.token === "string"
  ) {
    return body.token;
  }
  throw new Error("Asking for a credential got something else");
};

// As PopOS will use them: a room of its own made, seen and closed through the
// voice service, and LiveKit's signalling refusing whoever has no credential, or
// has the one they had before they were taken out.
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
  const knock = async (credential?: string): Promise<Response> =>
    await fetch(new URL("/rtc/validate", livekit), {
      headers:
        credential === undefined
          ? {}
          : { authorization: `Bearer ${credential}` },
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_MS),
    });
  const close = async (): Promise<Response> =>
    await expected("Closing it", ask("DELETE", `/${callId}`), 204);
  await expected(
    "Making a room through the voice service",
    ask("POST", "", { callId, kind: "channel", orgId: "popos-check" }),
    204
  );
  try {
    await expected("Asking who is in it", ask("GET", `/${callId}/people`), 200);
    const credential = await credentialIn(
      await expected(
        "Asking for a credential",
        ask("POST", `/${callId}/tokens`, {
          identity: "u:popos-check",
          kind: "person",
          name: "PopOS",
          publish: { audio: true, screen: false, video: true },
          reopen: false,
          ttlSeconds: 60,
        }),
        200
      )
    );
    await expected("Using it at LiveKit's signalling", knock(credential), 200);
    // LiveKit counts in seconds, and still takes one made in that of the cut.
    await wait(1100);
    // They never came in, which some versions call not found.
    await expected(
      "Taking its person out",
      ask("DELETE", `/${callId}/people/u%3Apopos-check`),
      204,
      404
    );
    await expected(
      `A credential used after its person was taken out, which a voice service without its commit ${REVOKES} leaves working,`,
      knock(credential),
      401
    );
  } catch (error) {
    // What went wrong first is what to say, whether or not the room closes.
    await Promise.allSettled([close()]);
    throw error;
  }
  await close();
  await expected("Asking for it again", ask("GET", `/${callId}/people`), 404);
  await expected(
    "Reaching LiveKit's signalling with no credential",
    knock(),
    401
  );
}

export interface Deps {
  // Whether PopOS takes the token of the agents' program.
  listens?: (url: string, token: string) => Promise<boolean>;
  tryKeys?: (keys: ProviderKeys) => Promise<void>;
  addresses?: () => string[];
  certificateMs?: number;
  docker: Docker;
  names?: (name: string) => Promise<Names>;
  say: (line: string) => void;
  startMs?: number;
  taken?: (addresses: string[]) => Promise<boolean>;
  tryOut?: (reach: Reach) => Promise<void>;
  tryTurn?: (reach: TurnReach) => Promise<void>;
}

// Until it works or the time is over, one try after the other.
const within = async (ms: number, attempt: () => Promise<void>) => {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- one try after the other
      await attempt();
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

const again = (slug: string, { dir }: Files, more: string): string => {
  const root = path.dirname(dir);
  const where =
    root === defaultRoot() ? "" : ` --root '${root.replaceAll("'", "'\\''")}'`;
  return `npm run calls-host -- ${slug} ${more}${where}`;
};

const compose = (
  { agentsUrl, files, turnDomain }: Plan,
  ...services: string[]
): string[] => [
  "compose",
  "--progress",
  "quiet",
  "--env-file",
  files.settings,
  "--env-file",
  files.secrets,
  ...(agentsUrl === ""
    ? []
    : ["--env-file", files.agents, "--env-file", files.bridge]),
  "--file",
  path.join(REPO, "deploy", "calls.yaml"),
  ...(agentsUrl === ""
    ? []
    : ["--file", path.join(REPO, "deploy", "calls-agents.yaml")]),
  ...(turnDomain === ""
    ? []
    : ["--file", path.join(REPO, "deploy", "calls-turn.yaml")]),
  ...UP,
  // What listened on 443, once the name is taken away.
  "--remove-orphans",
  ...services,
];

// Started after the rest, so nothing about port 443 keeps the calls from working.
// Then the certificate, and then the way back: a relay reaches LiveKit by this host's
// public address, and not every cloud lets a machine reach its own.
async function turnAnswered(
  slug: string,
  plan: Plan,
  {
    certificateMs = CERTIFICATE_MS,
    docker: run,
    tryTurn: attempt = tryTurn,
  }: Deps
): Promise<void> {
  const { files, ports, publicIp, turnDomain } = plan;
  const name = `${projectOf(slug)}-turn-1`;
  // LiveKit remembers for 5 minutes or more who it sent there.
  const untilThen = `\nUntil it does, LiveKit goes on sending there whoever failed to connect by the other ports. To stop that, which ends the calls in progress: ${again(slug, files, "--turn-domain none")}`;
  try {
    await run(compose(plan, "turn"));
    await within(certificateMs, async () => {
      await attempt({ domain: turnDomain });
    });
  } catch (error) {
    // Started again, it asks for the certificate again. Left running, it may not.
    await Promise.allSettled([run(["stop", name])]);
    throw new Error(
      `The calls work, but not through port 443: ${message(error)}. Is 443/tcp open to the internet? See why with: docker logs --tail 50 ${name}${untilThen}`,
      { cause: error }
    );
  }
  try {
    await run([
      "exec",
      `${projectOf(slug)}-livekit-1`,
      "nc",
      "-z",
      "-w",
      "5",
      publicIp,
      ports.POPOS_CALLS_TCP_PORT,
    ]);
  } catch (error) {
    throw new Error(
      `The calls work, but not through port 443: from inside, this host doesn't reach its own public address ${publicIp}. See "Networks that only let 443 out" in docs/calls-host.md${untilThen}`,
      { cause: error }
    );
  }
}

// Started after the rest too, for the same reason. Without its token, PopOS
// offers no call with an agent, so it gets that only once this works.
async function agentsAnswered(
  slug: string,
  plan: Plan,
  { docker: run, tryKeys: attempt = tryKeys }: Deps
): Promise<void> {
  try {
    await attempt(
      keysIn(plan.files.agents, readNamed(plan.files.agents, AGENTS_KEYS))
    );
    await run(compose(plan, "agents"));
  } catch (error) {
    throw new Error(
      `The calls work, but agents have no voice in them: ${message(error)}. If its program started, see why with: docker logs --tail 50 ${projectOf(slug)}-agents-1`,
      { cause: error }
    );
  }
}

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
  // Empty: agents have no voice.
  agentsUrl: string;
  files: Files;
  firewalled: string | undefined;
  image: string;
  ports: Ports;
  privateIp: string;
  publicIp: string;
  // Empty: port 443 stays closed.
  turnDomain: string;
  // The last image that worked, when it is another one.
  worked: string | undefined;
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

const CLOSE =
  "or close it with --turn-domain none, which ends the calls in progress";

// Before anything is touched: LiveKit starts again with the name, which ends the
// calls in progress. While port 443 is this one's already, only what changed is
// asked, so a DNS that is down doesn't keep the calls from being mended.
async function checkTurn(
  slug: string,
  { domain, publicIp }: { domain: string; publicIp: string },
  settings: Env,
  deps: Deps
): Promise<void> {
  const {
    addresses = addressesHere,
    docker: run,
    names = lookUp,
    say,
    taken = portTaken,
  } = deps;
  const own = await run([
    "ps",
    "--filter",
    `label=com.docker.compose.project=${projectOf(slug)}`,
    "--filter",
    "publish=443",
    "--format",
    "{{.Names}}",
  ]);
  if (own === "" && (await taken(addresses()))) {
    throw new Error(
      `Another program on this host answers on port 443, which --turn-domain needs for itself. Stop it, ${CLOSE}`
    );
  }
  const changed =
    domain !== settings.POPOS_CALLS_TURN_DOMAIN ||
    publicIp !== settings.POPOS_CALLS_PUBLIC_IP;
  if (own !== "" && !changed) {
    return;
  }
  let found: Names;
  try {
    found = await names(domain);
  } catch (error) {
    if (changed) {
      throw error;
    }
    say(
      `WARNING: ${message(error)}, so whether ${domain} still leads here was not checked. If it doesn't, port 443 gets no certificate`
    );
    return;
  }
  try {
    checkNames(domain, publicIp, found);
  } catch (error) {
    throw new Error(`${message(error)}. Mend it, ${CLOSE}`, { cause: error });
  }
}

// Everything is read and checked before anything is written.
async function planOf(
  options: Options,
  files: Files,
  deps: Deps
): Promise<Plan> {
  const { addresses = addressesHere, docker: run } = deps;
  const settings = readNamed(files.settings, SETTINGS);
  const privateIp = options.privateIp ?? settings.POPOS_CALLS_PRIVATE_IP;
  const publicIp = options.publicIp ?? settings.POPOS_CALLS_PUBLIC_IP;
  const ref = options.voiceImage ?? settings.POPOS_CALLS_VOICE_IMAGE;
  if (privateIp === undefined || publicIp === undefined || ref === undefined) {
    throw new UsageError(
      "The first run needs --private-ip, --public-ip and --voice-image"
    );
  }
  const firewalled = options.behindCloudFirewall
    ? privateIp
    : settings.POPOS_CALLS_FIREWALLED_IP;
  checkAddresses(privateIp, publicIp, addresses(), firewalled);
  const ports = portsIn(settings);
  const turnDomain =
    options.turnDomain ??
    turnDomainIn(settings.POPOS_CALLS_TURN_DOMAIN ?? NONE);
  if (turnDomain !== "") {
    if (Object.values(ports).includes("443")) {
      throw new Error("--turn-domain needs port 443 for itself");
    }
    // LiveKit relays to none of these, and no authority reaches them for the
    // certificate.
    if (PRIVATE.check(publicIp)) {
      throw new Error(
        `--turn-domain needs a --public-ip that the internet reaches, and ${publicIp} is of a private network. Without it: --turn-domain none`
      );
    }
    await checkTurn(
      options.slug,
      { domain: turnDomain, publicIp },
      settings,
      deps
    );
  }
  const agentsUrl =
    options.agentsUrl ?? agentsUrlIn(settings.POPOS_CALLS_AGENTS_URL ?? NONE);
  if (agentsUrl !== "") {
    keysIn(files.agents, readNamed(files.agents, AGENTS_KEYS));
    if (existsSync(files.bridge)) {
      bridgeTokenIn(files.bridge, readNamed(files.bridge, [BRIDGE]));
    }
  }
  const image = await voiceImage(run, ref, options.dryRun);
  // After what takes long: whoever else starts these is seen as late as it can be.
  await checkMade(options.slug, files, run);
  const worked = settings.POPOS_CALLS_VOICE_IMAGE_WORKED;
  return {
    agentsUrl,
    files,
    firewalled,
    image,
    ports,
    privateIp,
    publicIp,
    turnDomain,
    worked: worked === image ? undefined : worked,
  };
}

const sayPlan = (
  slug: string,
  plan: Plan,
  say: (line: string) => void
): void => {
  const { agentsUrl, files, image, ports, privateIp, publicIp } = plan;
  const { turnDomain, worked } = plan;
  say(
    `Calls of ${slug} (${existsSync(files.secrets) ? "already here" : "new"})`
  );
  say(
    `  private     ${privateIp}, ports ${ports.POPOS_CALLS_SIGNAL_PORT} (LiveKit's signalling and commands) and ${ports.POPOS_CALLS_VOICE_PORT} (voice service), for PopOS alone`
  );
  if (!OVERLAY.check(privateIp)) {
    say(
      "  WARNING     only the cloud's firewall keeps those two ports from the internet, and nothing here can check it"
    );
  }
  say(
    `  public      ${publicIp}, ports ${ports.POPOS_CALLS_TCP_PORT}/tcp and ${ports.POPOS_CALLS_UDP_PORT}/udp, for audio and video${PRIVATE.check(publicIp) ? ". That address is of a private network: only whoever is on it hears anyone" : ""}`
  );
  if (turnDomain !== "") {
    say(
      `  turn        ${turnDomain}, port 443/tcp, for browsers whose network lets nothing else out. Its certificate comes from Let's Encrypt`
    );
  }
  say(
    `  voice       ${image}${worked === undefined ? "" : ` (the last that worked is ${worked})`}`
  );
  if (agentsUrl !== "") {
    say(
      `  agents      have a voice: what people say to them goes to Deepgram, what they answer to ElevenLabs, and both to PopOS at ${agentsUrl}`
    );
  }
  say(`  files       ${files.dir}`);
};

// Up and working, or why not, with the way back when another image worked.
async function start(slug: string, plan: Plan, deps: Deps): Promise<Reach> {
  const { files, ports, privateIp, worked } = plan;
  const { startMs = START_MS, tryOut: attempt = tryOut } = deps;
  const reach: Reach = {
    livekit: `http://${privateIp}:${ports.POPOS_CALLS_SIGNAL_PORT}`,
    token: voiceTokenIn(files.secrets),
    voice: `http://${privateIp}:${ports.POPOS_CALLS_VOICE_PORT}`,
  };
  const goBack =
    worked === undefined
      ? ""
      : `\nTo go back to the voice service that worked: ${again(slug, files, `--voice-image ${worked}`)}`;
  try {
    await deps.docker(compose(plan, "livekit", "voice"));
  } catch (error) {
    throw new Error(`${message(error)}${goBack}`, { cause: error });
  }
  let trouble: unknown;
  try {
    await within(startMs, async () => {
      await attempt(reach);
    });
  } catch (error) {
    trouble = error;
  }
  // Another run, of another folder, may have made them again meanwhile. That is
  // also why these would not answer.
  await checkMade(slug, files, deps.docker);
  if (trouble !== undefined) {
    throw new Error(
      `The calls are running but don't work yet. ${message(trouble)}. See why with: docker logs --tail 50 ${projectOf(slug)}-voice-1${goBack}`,
      { cause: trouble }
    );
  }
  return reach;
}

// Agents with a voice. `given`: what PopOS was given for the calls alone.
async function giveVoice(
  slug: string,
  plan: Plan,
  deps: Deps,
  given: string
): Promise<void> {
  await agentsAnswered(slug, plan, deps);
  const { agentsUrl, files } = plan;
  const token = bridgeTokenIn(files.bridge, readNamed(files.bridge, [BRIDGE]));
  writeFile(files.popos, `${given}TUCANO_VOICE_BRIDGE_TOKEN='${token}'\n`);
  const { listens = poposListens, say } = deps;
  say(
    (await listens(agentsUrl, token))
      ? `Agents have a voice, and PopOS answers their program at ${agentsUrl}`
      : `The agents' program is ready, but PopOS doesn't take its token at ${agentsUrl} yet. Give it the new line of ${files.popos}, TUCANO_VOICE_BRIDGE_TOKEN, and run this again to check`
  );
}

async function bringUp(options: Options, deps: Deps): Promise<void> {
  const { slug } = options;
  const { say } = deps;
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
  // A run that was killed leaves what it was writing, secrets and all.
  for (const file of [
    files.secrets,
    files.settings,
    files.popos,
    files.bridge,
  ]) {
    dropHalf(file);
  }
  writeOnce(files.secrets, secretsText);
  if (plan.agentsUrl !== "") {
    writeOnce(files.bridge, bridgeText);
  }
  const settings = readEnv(files.settings);
  const before = existsSync(files.settings)
    ? readFileSync(files.settings, "utf-8")
    : SETTINGS_HEAD;
  const saved = setEnv(before, {
    ...LIMITS,
    ...Object.fromEntries(
      Object.entries(settings).filter(([name]) => Object.hasOwn(LIMITS, name))
    ),
    ...plan.ports,
    POPOS_CALLS_AGENTS_URL: plan.agentsUrl,
    POPOS_CALLS_PRIVATE_IP: plan.privateIp,
    POPOS_CALLS_PUBLIC_IP: plan.publicIp,
    POPOS_CALLS_SLUG: slug,
    POPOS_CALLS_TURN_DENY:
      plan.turnDomain === "" ? "" : everyoneBut(plan.publicIp).join(","),
    POPOS_CALLS_TURN_DOMAIN: plan.turnDomain,
    POPOS_CALLS_VOICE_IMAGE: plan.image,
    ...(plan.firewalled === undefined
      ? {}
      : { POPOS_CALLS_FIREWALLED_IP: plan.firewalled }),
  });
  writeFile(files.settings, saved);
  // There only while what it says is known to work.
  rmSync(files.popos, { force: true });
  say("Files ready");

  const reach = await start(slug, plan, deps);
  writeFile(
    files.settings,
    setEnv(saved, { POPOS_CALLS_VOICE_IMAGE_WORKED: plan.image })
  );
  say(
    "LiveKit and the voice service answer: a room was made and closed, and the credential of whoever was taken out was refused"
  );

  const given = `# For PopOS's server.env. It holds the voice service's token: move it by a private way and delete the copies.
TUCANO_VOICE_URL='${reach.voice}'
TUCANO_VOICE_TOKEN='${reach.token}'
TUCANO_LIVEKIT_URL='${reach.livekit}'
`;
  writeFile(files.popos, given);
  say(
    `What PopOS needs is in ${files.popos}. Add its lines to the installation's server.env and run new-client there again`
  );
  say(
    `Browsers have to reach ${plan.publicIp} on ${plan.ports.POPOS_CALLS_TCP_PORT}/tcp and ${plan.ports.POPOS_CALLS_UDP_PORT}/udp. That was not tried from here`
  );
  // Neither needs the other, so both are tried, and what failed is said at the end.
  const failed: unknown[] = [];
  const attempt = async (part: () => Promise<void>): Promise<void> => {
    try {
      await part();
    } catch (error) {
      failed.push(error);
    }
  };
  if (plan.agentsUrl !== "") {
    await attempt(async () => {
      await giveVoice(slug, plan, deps, given);
    });
  }
  if (plan.turnDomain !== "") {
    await attempt(async () => {
      await turnAnswered(slug, plan, deps);
      say(
        `Port 443 answers as ${plan.turnDomain}, with a certificate of its own. Whether the internet reaches it was not tried from here`
      );
    });
  }
  if (failed.length > 0) {
    throw new AggregateError(failed, failed.map(message).join("\n"));
  }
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
