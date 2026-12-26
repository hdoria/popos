// Agents with a voice in one company's calls (docs/adr/0019-voz-dos-agentes.md):
// where their program finds PopOS, the keys it hears and speaks with, and
// whether all of that answers (deploy/calls-agents.yaml). Nothing here says a
// key or a token.
import { randomBytes } from "node:crypto";

import type { Env } from "./installation";

const REQUEST_MS = 10_000;

export const KEYS = {
  deepgram: "POPOS_CALLS_DEEPGRAM_KEY",
  elevenlabs: "POPOS_CALLS_ELEVENLABS_KEY",
} as const;
export const BRIDGE = "POPOS_CALLS_BRIDGE_TOKEN";

export interface ProviderKeys {
  deepgram: string;
  elevenlabs: string;
}

// PopOS's address as people open it. What is said in the calls goes there, so
// never in the clear.
export function checkAgentsUrl(address: string): string {
  const url = URL.canParse(address) ? new URL(address) : undefined;
  if (url?.protocol !== "https:" || `${url.origin}/` !== url.href) {
    throw new Error(
      `--agents must be the address people open PopOS by, such as https://popos.example.com, not "${address}"`
    );
  }
  return url.origin;
}

export function keysIn(file: string, values: Env): ProviderKeys {
  const at = (name: string): string => {
    const value = values[name] ?? "";
    if (!/^[\w-]{20,200}$/u.test(value)) {
      throw new Error(
        `--agents needs ${name} in ${file}, and ${value === "" ? "it isn't there" : "what is there is not a key"}. See "Agents with a voice" in docs/calls-host.md`
      );
    }
    return value;
  };
  return { deepgram: at(KEYS.deepgram), elevenlabs: at(KEYS.elevenlabs) };
}

export const bridgeText = (): string =>
  [
    "# What the agents' program shows PopOS. Made once by ops/calls-host.ts and never replaced.",
    `${BRIDGE}=${randomBytes(32).toString("hex")}`,
    "",
  ].join("\n");

export function bridgeTokenIn(file: string, values: Env): string {
  const token = values[BRIDGE] ?? "";
  if (!/^[0-9a-f]{64}$/u.test(token)) {
    throw new Error(
      `${file} is damaged or was edited. Remove it and run this again to make another token, and then give PopOS the new popos.env`
    );
  }
  return token;
}

const knock = async (
  who: string,
  url: URL,
  headers: Record<string, string>
): Promise<void> => {
  let status = 0;
  try {
    const answer = await fetch(url, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_MS),
    });
    ({ status } = answer);
    await answer.body?.cancel();
  } catch (error) {
    throw new Error(`${who} didn't answer`, { cause: error });
  }
  if (status !== 200) {
    throw new Error(`${who} answered ${status} to its key`);
  }
};

const PROVIDERS = {
  deepgram: "https://api.deepgram.com",
  elevenlabs: "https://api.elevenlabs.io",
};

// A key that is refused leaves an agent in the call that hears nothing or says
// nothing, so both are tried first. Neither question costs anything.
export async function tryKeys(
  { deepgram, elevenlabs }: ProviderKeys,
  at = PROVIDERS
): Promise<void> {
  await knock("Deepgram", new URL("/v1/auth/token", at.deepgram), {
    authorization: `Token ${deepgram}`,
  });
  // What the voice service asks to give each agent a voice.
  await knock("ElevenLabs", new URL("/v2/voices?page_size=1", at.elevenlabs), {
    "xi-api-key": elevenlabs,
  });
}

// Whether PopOS takes that token already. It can't before it is given it.
export async function poposListens(
  url: string,
  token: string
): Promise<boolean> {
  try {
    const answer = await fetch(new URL("/voice-bridge/events", url), {
      body: JSON.stringify({ events: [] }),
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_MS),
    });
    await answer.body?.cancel();
    return answer.status === 200;
  } catch {
    return false;
  }
}
