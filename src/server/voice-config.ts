// Where the media of calls goes, from the operator's settings (docs/server.md):
// the voice service (agentes-voice), which controls LiveKit, and LiveKit's own
// signalling address. Both answer only on a private network, and the browser
// never hears of either. A problem names the setting and never repeats what it
// says.
import { readFileSync, statSync } from "node:fs";
import path from "node:path";

export interface VoiceConfig {
  // LiveKit's signalling, as this server reaches it.
  livekit: URL;
  // The voice service.
  service: URL;
  token: string;
}

const NAMES = [
  "VOICE_URL",
  "VOICE_TOKEN",
  "VOICE_TOKEN_FILE",
  "LIVEKIT_URL",
] as const;
type Name = (typeof NAMES)[number];

const LONGEST_SECRET = 1024;
// The voice service refuses a shorter one itself.
const SHORTEST_SECRET = 32;

const wrong = (name: Name, why: string): never => {
  throw new Error(`TUCANO_${name} ${why}`);
};

function secretFile(file: string): string {
  if (!path.isAbsolute(file)) {
    wrong("VOICE_TOKEN_FILE", "must be an absolute path");
  }
  try {
    if (statSync(file).size <= LONGEST_SECRET) {
      return readFileSync(file, "utf-8").trim();
    }
  } catch {
    return wrong("VOICE_TOKEN_FILE", "names a file this server can't read");
  }
  return wrong("VOICE_TOKEN_FILE", "names a file that is too large");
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
  if (set.VOICE_TOKEN !== undefined && set.VOICE_TOKEN_FILE !== undefined) {
    wrong("VOICE_TOKEN_FILE", "and TUCANO_VOICE_TOKEN can't both be set");
  }
  const service = originOf("VOICE_URL", set.VOICE_URL);
  const livekit = originOf("LIVEKIT_URL", set.LIVEKIT_URL);
  const token =
    set.VOICE_TOKEN_FILE === undefined
      ? set.VOICE_TOKEN
      : secretFile(set.VOICE_TOKEN_FILE);
  if (token === undefined) {
    return wrong("VOICE_TOKEN", "is missing: other settings of calls are set");
  }
  if (token.length < SHORTEST_SECRET || !/^[!-~]+$/u.test(token)) {
    wrong(
      set.VOICE_TOKEN_FILE === undefined ? "VOICE_TOKEN" : "VOICE_TOKEN_FILE",
      `must have at least ${SHORTEST_SECRET} characters, without spaces`
    );
  }
  return { livekit, service, token };
}
