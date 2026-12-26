// Where the media of calls goes, from the operator's settings (docs/server.md):
// the voice service (agentes-voice), which controls LiveKit, and LiveKit's own
// signalling address. Both answer only on a private network, and the browser
// never hears of either. A problem names the setting and never repeats what it
// says.
import { readFileSync, statSync } from "node:fs";
import path from "node:path";

export interface VoiceConfig {
  // What the voice service shows when it asks this server something, once agents
  // have a voice. Unset: they don't, and calls are between people.
  bridge?: string;
  // LiveKit's signalling, as this server reaches it.
  livekit: URL;
  // The voice service.
  service: URL;
  token: string;
}

const NAMES = [
  "VOICE_BRIDGE_TOKEN",
  "VOICE_BRIDGE_TOKEN_FILE",
  "VOICE_URL",
  "VOICE_TOKEN",
  "VOICE_TOKEN_FILE",
  "LIVEKIT_URL",
] as const;
type Name = (typeof NAMES)[number];
type SecretName = "VOICE_BRIDGE_TOKEN" | "VOICE_TOKEN";

const LONGEST_SECRET = 1024;
// The voice service refuses a shorter one itself.
const SHORTEST_SECRET = 32;

const wrong = (name: Name, why: string): never => {
  throw new Error(`TUCANO_${name} ${why}`);
};

function secretFile(name: `${SecretName}_FILE`, file: string): string {
  if (!path.isAbsolute(file)) {
    wrong(name, "must be an absolute path");
  }
  try {
    if (statSync(file).size <= LONGEST_SECRET) {
      return readFileSync(file, "utf-8").trim();
    }
  } catch {
    return wrong(name, "names a file this server can't read");
  }
  return wrong(name, "names a file that is too large");
}

// A secret given in its setting or in a file, if it is given.
function secretOf(
  set: Partial<Record<Name, string>>,
  name: SecretName
): string | undefined {
  const inFile = `${name}_FILE` as const;
  const file = set[inFile];
  if (set[name] !== undefined && file !== undefined) {
    wrong(inFile, `and TUCANO_${name} can't both be set`);
  }
  const secret = file === undefined ? set[name] : secretFile(inFile, file);
  if (
    secret !== undefined &&
    (secret.length < SHORTEST_SECRET || !/^[!-~]+$/u.test(secret))
  ) {
    wrong(
      file === undefined ? name : inFile,
      `must have at least ${SHORTEST_SECRET} characters, without spaces`
    );
  }
  return secret;
}

function originOf(name: Name, value: string | undefined): URL {
  if (value === undefined) {
    return wrong(name, "is missing: other settings of calls are set");
  }
  const url = URL.canParse(value) ? new URL(value) : undefined;
  const plain =
    url !== undefined &&
    (url.protocol === "http:" || url.protocol === "https:") &&
    url.username === "" &&
    url.password === "" &&
    url.pathname === "/" &&
    url.search === "" &&
    url.hash === "";
  return plain
    ? url
    : wrong(name, "must be an address like http://10.0.0.2:7880");
}

// Undefined when no setting of calls has a value: this server offers no calls.
export function voiceConfig(
  env: Readonly<Record<string, string | undefined>>
): VoiceConfig | undefined {
  const set: Partial<Record<Name, string>> = Object.fromEntries(
    NAMES.flatMap((name) => {
      const value = env[`TUCANO_${name}`]?.trim();
      return value === undefined || value === "" ? [] : [[name, value]];
    })
  );
  if (Object.keys(set).length === 0) {
    return undefined;
  }
  const service = originOf("VOICE_URL", set.VOICE_URL);
  const livekit = originOf("LIVEKIT_URL", set.LIVEKIT_URL);
  const token = secretOf(set, "VOICE_TOKEN");
  if (token === undefined) {
    return wrong("VOICE_TOKEN", "is missing: other settings of calls are set");
  }
  const bridge = secretOf(set, "VOICE_BRIDGE_TOKEN");
  // Each side shows its own: the service's token opens every room.
  if (bridge === token) {
    wrong("VOICE_BRIDGE_TOKEN", "must not be the same as TUCANO_VOICE_TOKEN");
  }
  return {
    livekit,
    service,
    token,
    ...(bridge === undefined ? {} : { bridge }),
  };
}
